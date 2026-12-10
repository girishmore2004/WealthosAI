import { BadRequestException, Injectable, Logger, NotFoundException } from "@nestjs/common";
import { AlertSeverity, AlertType, Prisma } from "@wealthos/db";
import { PrismaService } from "../prisma/prisma.service";
import { InsurancePremiumScheduleService } from "../insurance/insurance-premium-schedule.service";
import { InvestmentLedgerService } from "../investments/investment-ledger.service";
import { RecurrenceGeneratorService } from "../common/recurrence/recurrence-generator.service";
import { nextOccurrenceDate } from "../common/recurrence/recurrence.util";
import { GoalFundingService } from "../financial-core/goal-funding/goal-funding.service";
import { ReceivablesService } from "../receivables/receivables.service";

const DAY_MS = 86_400_000;
const utcDay = (d: Date) => new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()));
const ymd = (d: Date) => d.toISOString().slice(0, 10);
const inr = (v: string | number | Prisma.Decimal | null | undefined) => `₹${Number(v ?? 0).toLocaleString("en-IN", { maximumFractionDigits: 2 })}`;
const monthKey = (d: Date) => `${d.getUTCFullYear()}${String(d.getUTCMonth() + 1).padStart(2, "0")}`;

/** What an Action Center notification can do. Each kind maps to ONE existing service method. */
export type ActionKind = "SIP_INSTALMENT" | "PREMIUM" | "RECURRING" | "RECEIVABLE" | "GOAL_PLAN" | "UNDO_PREMIUM" | "UNDO_SIP" | "UNDO_GOAL" | "REMINDER";
export type ActionVerb = "PAID" | "PAID_AMOUNT" | "SKIP" | "FAILED" | "LINK" | "CONFIRM" | "RECEIVED" | "UNDO" | "OK";

export interface ActionCandidate {
  type: AlertType;
  severity: AlertSeverity;
  title: string;
  message: string;
  dedupeKey: string;
  dueDate?: Date;
  actionKind?: ActionKind;
  actionPayload?: Prisma.InputJsonValue;
  entityType?: string;
  entityId?: string;
  link?: string;
}

export interface ActInput {
  amount?: number;
  expenseId?: string;
  date?: string;
}

/**
 * Schedules across sections — the "human in the loop or automatic" layer.
 *
 * Every schedule has a mode: ASK (notify and wait for the user) or AUTO (record on the due date,
 * then tell the user, with undo). This service does three things and adds NO financial maths:
 *   1. run():   the AUTO half — premiums, SIP instalments and goal plans due today, each through the
 *               module's own idempotent method (recurring income/expenses keep their own job).
 *   2. actionCandidates(): what the Action Center should show (due items with buttons, reminders,
 *               "added automatically — looks right?" notices).
 *   3. act():   one button press → one existing service call.
 */
@Injectable()
export class ScheduleRunnerService {
  private readonly logger = new Logger(ScheduleRunnerService.name);

  constructor(
    private prisma: PrismaService,
    private premiums: InsurancePremiumScheduleService,
    private ledger: InvestmentLedgerService,
    private recurrence: RecurrenceGeneratorService,
    private goalFunds: GoalFundingService,
    private receivables: ReceivablesService,
  ) {}

  // --- 1. AUTO ---------------------------------------------------------------------------------

  async runForUser(userId: string, now: Date = new Date()) {
    const result = { premiums: 0, sips: 0, goals: 0 };
    try {
      result.premiums = (await this.premiums.runForUser(userId, now)).filter((r) => r.outcome === "POSTED").length;
    } catch (err) {
      this.logger.error(`premium run failed for ${userId}: ${(err as Error).message}`);
    }
    try {
      result.sips = (await this.ledger.runAutoSips(userId, now)).reduce((n, r) => n + r.created.length, 0);
    } catch (err) {
      this.logger.error(`SIP run failed for ${userId}: ${(err as Error).message}`);
    }
    try {
      result.goals = await this.runAutoGoals(userId, now);
    } catch (err) {
      this.logger.error(`goal plan run failed for ${userId}: ${(err as Error).message}`);
    }
    return result;
  }

  async runAll(now: Date = new Date()) {
    const [a, b, c] = await Promise.all([
      this.prisma.client.insurancePolicy.findMany({ where: { premiumMode: { in: ["ASK", "AUTO"] } }, select: { userId: true }, distinct: ["userId"] }),
      this.prisma.client.investment.findMany({ where: { sipMode: "AUTO", sipActive: true }, select: { userId: true }, distinct: ["userId"] }),
      this.prisma.client.goal.findMany({ where: { contributionMode: "AUTO", archivedAt: null }, select: { userId: true }, distinct: ["userId"] }),
    ]);
    const users = Array.from(new Set([...a, ...b, ...c].map((r) => r.userId)));
    let posted = 0;
    for (const userId of users) {
      const r = await this.runForUser(userId, now);
      posted += r.premiums + r.sips + r.goals;
    }
    return { users: users.length, posted };
  }

  /** The planned monthly contribution of each goal in ASK / AUTO mode, with this month's due date. */
  private async goalPlans(userId: string, now: Date) {
    const goals = await this.prisma.client.goal.findMany({
      where: { userId, archivedAt: null, contributionMode: { in: ["ASK", "AUTO"] } },
      select: { id: true, name: true, contributionMode: true, contributionDay: true, contributionAutoFrom: true },
    });
    if (goals.length === 0) return [];
    const funds = await this.goalFunds.listFunds(userId, { now });
    const planned = new Map(funds.map((f) => [f.id, f.monthlyContribution ? Number(f.monthlyContribution) : 0]));
    return goals
      .map((g) => {
        const amount = planned.get(g.id) ?? 0;
        const y = now.getUTCFullYear();
        const m = now.getUTCMonth();
        const lastDay = new Date(Date.UTC(y, m + 1, 0)).getUTCDate();
        const dueDate = new Date(Date.UTC(y, m, Math.min(g.contributionDay ?? 1, lastDay)));
        return { ...g, amount, dueDate, key: `gplan_${g.id}_${monthKey(dueDate)}` };
      })
      .filter((g) => g.amount > 0);
  }

  private async planRecorded(userId: string, key: string) {
    const [g, e] = await Promise.all([
      this.prisma.client.goalEntry.findFirst({ where: { userId, idempotencyKey: key }, select: { id: true } }),
      this.prisma.client.emergencyFundEntry.findFirst({ where: { userId, idempotencyKey: key }, select: { id: true } }),
    ]);
    return g ?? e ?? null;
  }

  private async addGoalPlanEntry(userId: string, goalId: string, key: string, amount: number, date: Date, auto: boolean) {
    return this.goalFunds.addEntry(userId, goalId, {
      type: "ALLOCATE",
      amount,
      occurredAt: date.toISOString(),
      reason: "Monthly contribution",
      notes: auto ? "Added automatically from your monthly plan" : "Confirmed from your monthly plan",
      requestId: key,
    });
  }

  /** AUTO goal plans: this month's planned amount on its day, once (idempotent per goal per month). */
  private async runAutoGoals(userId: string, now: Date) {
    let n = 0;
    for (const g of await this.goalPlans(userId, now)) {
      if (g.contributionMode !== "AUTO") continue;
      if (g.dueDate.getTime() > now.getTime()) continue;
      if (g.contributionAutoFrom && g.dueDate.getTime() < utcDay(g.contributionAutoFrom).getTime()) continue;
      if (await this.planRecorded(userId, g.key)) continue;
      try {
        await this.addGoalPlanEntry(userId, g.id, g.key, g.amount, g.dueDate, true);
        n++;
      } catch (err) {
        this.logger.warn(`goal plan ${g.id} not added: ${(err as Error).message}`);
      }
    }
    return n;
  }

  async setGoalMode(userId: string, goalId: string, mode: "OFF" | "ASK" | "AUTO", contributionDay?: number) {
    const goal = await this.prisma.client.goal.findFirst({ where: { id: goalId, userId, archivedAt: null } });
    if (!goal) throw new NotFoundException("Goal not found");
    const autoFrom = mode === "AUTO" ? (goal.contributionMode === "AUTO" && goal.contributionAutoFrom ? goal.contributionAutoFrom : utcDay(new Date())) : null;
    await this.prisma.client.goal.update({
      where: { id: goalId },
      data: { contributionMode: mode, contributionAutoFrom: autoFrom, ...(contributionDay !== undefined ? { contributionDay } : {}) },
    });
    return { goalId, mode, contributionDay: contributionDay ?? goal.contributionDay, autoFrom: autoFrom?.toISOString() ?? null };
  }

  // --- 2. what the Action Center shows -----------------------------------------------------------

  async actionCandidates(userId: string, now: Date = new Date()): Promise<ActionCandidate[]> {
    const settings = await this.prisma.client.userSettings.findUnique({ where: { userId }, select: { reminderDaysBefore: true } }).catch(() => null);
    const reminderDays = settings?.reminderDaysBefore ?? 3;
    const horizon = new Date(utcDay(now).getTime() + reminderDays * DAY_MS);
    const out: ActionCandidate[] = [];
    const safely = async (label: string, fn: () => Promise<void>) => {
      try {
        await fn();
      } catch (err) {
        this.logger.warn(`action candidates "${label}" skipped: ${(err as Error).message}`);
      }
    };

    // Run this user's schedules first (premiums, Auto SIPs, Auto goal plans), so the list reflects
    // today even when the nightly job could not run (e.g. no Redis). Every step is idempotent.
    await safely("schedule run", async () => {
      await this.runForUser(userId, now);
    });

    await safely("premiums", async () => {
      for (const p of await this.premiums.pending(userId)) {
        const dup = p.possibleDuplicateOf;
        out.push({
          type: "PREMIUM_DUE",
          severity: "WARNING",
          title: dup ? `${p.provider} premium — already added?` : `${p.provider} premium ${inr(p.amount)} is due`,
          message: dup
            ? `A similar expense exists near ${ymd(p.dueDate)}. Link it to this policy, or record the premium separately.`
            : `Due ${ymd(p.dueDate)} (${p.type.toLowerCase()} policy). Tap Paid once it is paid.`,
          dedupeKey: `premium-${p.policyId}-${p.periodKey}`,
          dueDate: p.dueDate,
          actionKind: "PREMIUM",
          actionPayload: { policyId: p.policyId, periodKey: p.periodKey, amount: p.amount, possibleDuplicateOf: dup },
          entityType: "INSURANCE_POLICY",
          entityId: p.policyId,
          link: `/protect?policy=${p.policyId}`,
        });
      }
      for (const e of await this.premiums.recentlyPosted(userId, 3, now)) {
        out.push({
          type: "SCHEDULE_POSTED",
          severity: "INFO",
          title: `${e.policy.provider} premium added to Expenses`,
          message: `${inr(e.amount?.toString())} for ${e.periodKey}, added automatically on ${ymd(e.dueDate)}. Looks right?`,
          dedupeKey: `premium-posted-${e.policyId}-${e.periodKey}`,
          dueDate: e.dueDate,
          actionKind: "UNDO_PREMIUM",
          actionPayload: { policyId: e.policyId, periodKey: e.periodKey, expenseId: e.expenseId },
          entityType: "INSURANCE_POLICY",
          entityId: e.policyId,
          link: `/protect?policy=${e.policyId}`,
        });
      }
      for (const u of await this.premiums.upcoming(userId, new Date(now.getTime() + DAY_MS))) {
        const d = new Date(u.date);
        if (d.getTime() > horizon.getTime()) continue;
        out.push({
          type: "PREMIUM_DUE",
          severity: "INFO",
          title: `${u.provider} premium ${inr(u.amount)} on ${ymd(d)}`,
          message: u.mode === "AUTO" ? "It will be added to Expenses automatically on that day." : "You will be asked to confirm it on that day.",
          dedupeKey: `premium-reminder-${u.policyId}-${u.periodKey}`,
          dueDate: d,
          actionKind: "REMINDER",
          entityType: "INSURANCE_POLICY",
          entityId: u.policyId,
          link: `/protect?policy=${u.policyId}`,
        });
      }
    });

    await safely("sips", async () => {
      for (const i of await this.ledger.pendingAskInstallments(userId, now)) {
        out.push({
          type: "SIP_DUE",
          severity: "WARNING",
          title: `${i.name} SIP ${inr(i.amount)} — paid?`,
          message: `Instalment due ${ymd(new Date(i.scheduledFor))}. Mark it paid, skipped or failed.`,
          dedupeKey: `sip-${i.investmentId}-${i.periodKey}`,
          dueDate: new Date(i.scheduledFor),
          actionKind: "SIP_INSTALMENT",
          actionPayload: { investmentId: i.investmentId, periodKey: i.periodKey, amount: i.amount },
          entityType: "INVESTMENT",
          entityId: i.investmentId,
          link: `/money/investments?tab=sips&holding=${i.investmentId}`,
        });
      }
      const recent = await this.prisma.client.investmentCashflow.findMany({
        where: { userId, origin: "RECURRING", type: "CONTRIBUTION", createdAt: { gte: new Date(now.getTime() - 3 * DAY_MS) }, investment: { sipMode: "AUTO" } },
        include: { investment: { select: { name: true } } },
        take: 30,
      });
      for (const c of recent) {
        out.push({
          type: "SCHEDULE_POSTED",
          severity: "INFO",
          title: `${c.investment.name} SIP recorded`,
          message: `${inr(c.amount.toString())} for ${c.periodKey ?? ymd(c.occurredAt)}, recorded automatically. Looks right?`,
          dedupeKey: `sip-posted-${c.id}`,
          dueDate: c.occurredAt,
          actionKind: "UNDO_SIP",
          actionPayload: { investmentId: c.investmentId, cashflowId: c.id, periodKey: c.periodKey },
          entityType: "INVESTMENT",
          entityId: c.investmentId,
          link: `/money/investments?tab=sips&holding=${c.investmentId}`,
        });
      }
      for (const s of await this.ledger.upcomingSips(userId, new Date(now.getTime() + DAY_MS))) {
        const d = new Date(s.date);
        if (d.getTime() > horizon.getTime() || s.mode === "OFF") continue;
        out.push({
          type: "SIP_DUE",
          severity: "INFO",
          title: `${s.name} SIP ${inr(s.amount)} on ${ymd(d)}`,
          message: s.mode === "AUTO" ? "It will be recorded automatically on that day." : "You will be asked to confirm it on that day.",
          dedupeKey: `sip-reminder-${s.investmentId}-${ymd(d)}`,
          dueDate: d,
          actionKind: "REMINDER",
          entityType: "INVESTMENT",
          entityId: s.investmentId,
          link: `/money/investments?tab=sips&holding=${s.investmentId}`,
        });
      }
    });

    await safely("recurring", async () => {
      for (const r of await this.recurrence.pendingAskOccurrences(userId, now)) {
        const isIncome = r.sourceType === "INCOME";
        out.push({
          type: "RECURRING_DUE",
          severity: "WARNING",
          title: isIncome ? `${r.label} ${inr(r.amount)} — received?` : `${r.label} ${inr(r.amount)} — paid?`,
          message: `${isIncome ? "Expected" : "Due"} ${ymd(r.occurrenceDate)}${r.waiting > 1 ? ` · ${r.waiting - 1} more waiting after this` : ""}. Confirm to add it to ${isIncome ? "Income" : "Expenses"}.`,
          dedupeKey: `recurring-${r.sourceType.toLowerCase()}-${r.templateId}-${ymd(r.occurrenceDate)}`,
          dueDate: r.occurrenceDate,
          actionKind: "RECURRING",
          actionPayload: { sourceType: r.sourceType, templateId: r.templateId, occurrenceDate: r.occurrenceDate.toISOString(), amount: r.amount },
          entityType: r.sourceType,
          entityId: r.templateId,
          link: isIncome ? "/money/income" : "/money/expenses",
        });
      }
    });

    await safely("receivables", async () => {
      const open = await this.receivables.list(userId, {});
      for (const r of open) {
        if (!r.expectedReturnAt || r.status === "CANCELLED" || r.status === "FULLY_RETURNED") continue;
        if (Number(r.outstandingAmount) <= 0) continue;
        const due = new Date(r.expectedReturnAt);
        if (due.getTime() > horizon.getTime()) continue;
        const overdue = due.getTime() < utcDay(now).getTime();
        out.push({
          type: "RECEIVABLE_DUE",
          severity: overdue ? "WARNING" : "INFO",
          title: `${r.person} ${overdue ? "was to return" : "returns"} ${inr(r.outstandingAmount)}`,
          message: `Expected ${ymd(due)}${r.purpose ? ` · ${r.purpose}` : ""}. Tap Received when the money is back.`,
          dedupeKey: `receivable-${r.id}-${ymd(due)}`,
          dueDate: due,
          actionKind: "RECEIVABLE",
          actionPayload: { receivableId: r.id, outstanding: r.outstandingAmount },
          entityType: "RECEIVABLE",
          entityId: r.id,
          link: `/money/receivables?id=${r.id}`,
        });
      }
    });

    await safely("goals", async () => {
      for (const g of await this.goalPlans(userId, now)) {
        const recorded = await this.planRecorded(userId, g.key);
        if (g.contributionMode === "ASK" && !recorded && g.dueDate.getTime() <= horizon.getTime()) {
          out.push({
            type: "GOAL_CONTRIBUTION_DUE",
            severity: g.dueDate.getTime() <= now.getTime() ? "WARNING" : "INFO",
            title: `Add ${inr(g.amount)} to ${g.name}?`,
            message: `Your monthly plan for ${g.name}, due ${ymd(g.dueDate)}. This sets money aside from your cash; nothing is spent.`,
            dedupeKey: `goal-plan-${g.id}-${monthKey(g.dueDate)}`,
            dueDate: g.dueDate,
            actionKind: "GOAL_PLAN",
            actionPayload: { goalId: g.id, key: g.key, amount: g.amount, dueDate: g.dueDate.toISOString() },
            entityType: "GOAL",
            entityId: g.id,
            link: `/money/goals?goal=${g.id}`,
          });
        }
        if (g.contributionMode === "AUTO" && recorded && Date.now() - g.dueDate.getTime() < 3 * DAY_MS) {
          out.push({
            type: "SCHEDULE_POSTED",
            severity: "INFO",
            title: `${inr(g.amount)} set aside for ${g.name}`,
            message: `Added automatically from your monthly plan on ${ymd(g.dueDate)}. Looks right?`,
            dedupeKey: `goal-posted-${g.id}-${monthKey(g.dueDate)}`,
            dueDate: g.dueDate,
            actionKind: "UNDO_GOAL",
            actionPayload: { goalId: g.id, entryId: recorded.id },
            entityType: "GOAL",
            entityId: g.id,
            link: `/money/goals?goal=${g.id}`,
          });
        }
      }
    });

    return out;
  }

  // --- 3. one button, one existing service call --------------------------------------------------

  async act(userId: string, alert: { actionKind: string | null; actionPayload: Prisma.JsonValue | null }, verb: ActionVerb, input: ActInput = {}) {
    const p = (alert.actionPayload ?? {}) as Record<string, unknown>;
    const str = (k: string) => {
      const v = p[k];
      if (typeof v !== "string" || !v) throw new BadRequestException(`This notification is missing "${k}".`);
      return v;
    };
    const amountOrNone = verb === "PAID_AMOUNT" ? this.requireAmount(input.amount) : undefined;

    switch (alert.actionKind) {
      case "SIP_INSTALMENT": {
        const status = verb === "PAID" || verb === "PAID_AMOUNT" ? "CONFIRMED" : verb === "SKIP" ? "SKIPPED" : verb === "FAILED" ? "FAILED" : null;
        if (!status) break;
        return this.ledger.recordSipInstallment(userId, str("investmentId"), { periodKey: str("periodKey"), status, ...(amountOrNone ? { amount: amountOrNone } : {}) });
      }
      case "PREMIUM": {
        const map: Partial<Record<ActionVerb, "PAID" | "SKIP" | "LINK">> = { PAID: "PAID", PAID_AMOUNT: "PAID", SKIP: "SKIP", LINK: "LINK" };
        const action = map[verb];
        if (!action) break;
        const expenseId = action === "LINK" ? (input.expenseId ?? (typeof p.possibleDuplicateOf === "string" ? p.possibleDuplicateOf : undefined)) : undefined;
        return this.premiums.resolvePeriod(userId, str("policyId"), str("periodKey"), {
          action,
          ...(amountOrNone ? { amount: amountOrNone } : {}),
          ...(input.date ? { paidAt: input.date } : {}),
          ...(expenseId ? { expenseId } : {}),
        });
      }
      case "RECURRING": {
        const sourceType = str("sourceType") as "INCOME" | "EXPENSE";
        if (verb === "CONFIRM" || verb === "PAID" || verb === "RECEIVED" || verb === "PAID_AMOUNT") {
          return this.recurrence.confirmAskOccurrence(userId, sourceType, str("templateId"), str("occurrenceDate"), amountOrNone);
        }
        if (verb === "SKIP") return this.recurrence.skipAskOccurrence(userId, sourceType, str("templateId"), str("occurrenceDate"));
        break;
      }
      case "RECEIVABLE": {
        if (verb !== "RECEIVED" && verb !== "PAID_AMOUNT") break;
        const amount = amountOrNone ?? Number(str("outstanding"));
        return this.receivables.recordRepayment(userId, str("receivableId"), {
          amount,
          returnedAt: input.date ?? new Date().toISOString(),
          idempotencyKey: `act-${str("receivableId")}-${amount}-${(input.date ?? new Date().toISOString()).slice(0, 10)}`,
        } as never);
      }
      case "GOAL_PLAN": {
        if (verb === "SKIP") return { skipped: true };
        if (verb !== "CONFIRM" && verb !== "PAID" && verb !== "PAID_AMOUNT") break;
        const amount = amountOrNone ?? Number(p.amount);
        return this.addGoalPlanEntry(userId, str("goalId"), str("key"), amount, input.date ? new Date(input.date) : new Date(), false);
      }
      case "UNDO_PREMIUM": {
        if (verb === "OK") return { ok: true };
        if (verb !== "UNDO") break;
        const expenseId = str("expenseId");
        await this.prisma.client.$transaction(async (tx) => {
          await tx.expense.deleteMany({ where: { id: expenseId, userId, sourceType: "INSURANCE_PREMIUM" } });
          await tx.insurancePremiumEvent.updateMany({ where: { policyId: str("policyId"), periodKey: str("periodKey"), userId }, data: { status: "SKIPPED", expenseId: null, notes: "Undone by you" } });
        });
        return { undone: true };
      }
      case "UNDO_SIP": {
        if (verb === "OK") return { ok: true };
        if (verb !== "UNDO") break;
        const investmentId = str("investmentId");
        await this.ledger.removeCashflow(userId, investmentId, str("cashflowId"));
        if (typeof p.periodKey === "string" && p.periodKey) {
          // Hold the period so the nightly run does not record it again.
          await this.ledger.recordSipInstallment(userId, investmentId, { periodKey: p.periodKey, status: "SKIPPED", notes: "Automatic record undone" }).catch(() => undefined);
        }
        return { undone: true };
      }
      case "UNDO_GOAL": {
        if (verb === "OK") return { ok: true };
        if (verb !== "UNDO") break;
        return this.goalFunds.removeEntry(userId, str("goalId"), str("entryId"));
      }
      case "REMINDER":
        if (verb === "OK") return { ok: true };
        break;
    }
    throw new BadRequestException(`"${verb}" is not available for this notification.`);
  }

  private requireAmount(amount: number | undefined): number {
    if (amount === undefined || !Number.isFinite(amount) || amount <= 0) throw new BadRequestException("Enter the amount.");
    return Math.round(amount * 100) / 100;
  }

  // --- overview: every schedule and the next 14 days --------------------------------------------

  async overview(userId: string, now: Date = new Date()) {
    const [policies, sips, incomes, expenses, goals, premiumsNext, sipsNext] = await Promise.all([
      this.prisma.client.insurancePolicy.findMany({ where: { userId }, select: { id: true, provider: true, type: true, premiumAmount: true, premiumFrequency: true, premiumMode: true, premiumStartDate: true } }),
      this.prisma.client.investment.findMany({ where: { userId, monthlyContribution: { not: null }, contributionStartDate: { not: null } }, select: { id: true, name: true, monthlyContribution: true, contributionFrequency: true, sipMode: true, sipActive: true } }),
      this.prisma.client.income.findMany({ where: { userId, recurrenceActive: true }, select: { id: true, label: true, amount: true, recurrence: true, recurrenceAskFirst: true, nextOccurrenceAt: true, receivedAt: true } }),
      this.prisma.client.expense.findMany({ where: { userId, recurrenceActive: true }, select: { id: true, merchant: true, amount: true, recurrence: true, recurrenceAskFirst: true, nextOccurrenceAt: true, spentAt: true, category: { select: { name: true } } } }),
      this.prisma.client.goal.findMany({ where: { userId, archivedAt: null }, select: { id: true, name: true, type: true, contributionMode: true, contributionDay: true, monthlyContribution: true } }),
      this.premiums.upcoming(userId, now),
      this.ledger.upcomingSips(userId, now),
    ]);
    const nextOf = (anchor: Date, rec: string | null) => {
      if (!rec || rec === "ONE_TIME") return null;
      let d: Date | null = anchor;
      for (let i = 0; i < 400 && d && d.getTime() < utcDay(now).getTime(); i++) d = nextOccurrenceDate(d, rec as never);
      if (d && d.getTime() === anchor.getTime()) d = nextOccurrenceDate(d, rec as never);
      return d;
    };
    const schedules = {
      premiums: policies.map((p) => ({ id: p.id, name: `${p.provider} (${p.type.toLowerCase()})`, amount: p.premiumAmount.toString(), frequency: p.premiumFrequency, mode: p.premiumMode, configured: !!p.premiumStartDate })),
      sips: sips.map((s) => ({ id: s.id, name: s.name, amount: s.monthlyContribution?.toString() ?? null, frequency: s.contributionFrequency, mode: s.sipMode, active: s.sipActive })),
      recurringIncome: incomes.map((i) => ({ id: i.id, name: i.label, amount: i.amount.toString(), frequency: i.recurrence, mode: i.recurrenceAskFirst ? "ASK" : "AUTO" })),
      recurringExpenses: expenses.map((e) => ({ id: e.id, name: e.merchant ?? e.category?.name ?? "Recurring expense", amount: e.amount.toString(), frequency: e.recurrence, mode: e.recurrenceAskFirst ? "ASK" : "AUTO" })),
      goals: goals.map((g) => ({ id: g.id, name: g.name, type: g.type, amount: g.monthlyContribution.toString(), frequency: "MONTHLY", mode: g.contributionMode, day: g.contributionDay })),
    };

    const end = utcDay(now).getTime() + 14 * DAY_MS;
    const upcoming: Array<{ kind: string; id: string; name: string; date: string; amount: string | null; mode: string; link: string }> = [];
    for (const p of premiumsNext) if (new Date(p.date).getTime() <= end) upcoming.push({ kind: "PREMIUM", id: p.policyId, name: `${p.provider} premium`, date: p.date, amount: p.amount, mode: p.mode, link: `/protect?policy=${p.policyId}` });
    for (const s of sipsNext) if (new Date(s.date).getTime() <= end && s.mode !== "OFF") upcoming.push({ kind: "SIP", id: s.investmentId, name: `${s.name} SIP`, date: s.date, amount: s.amount, mode: s.mode, link: `/money/investments?tab=sips&holding=${s.investmentId}` });
    for (const i of incomes) {
      const d = nextOf(i.nextOccurrenceAt ?? i.receivedAt, i.recurrence);
      if (d && d.getTime() <= end) upcoming.push({ kind: "INCOME", id: i.id, name: i.label, date: d.toISOString(), amount: i.amount.toString(), mode: i.recurrenceAskFirst ? "ASK" : "AUTO", link: "/money/income" });
    }
    for (const e of expenses) {
      const d = nextOf(e.nextOccurrenceAt ?? e.spentAt, e.recurrence);
      if (d && d.getTime() <= end) upcoming.push({ kind: "EXPENSE", id: e.id, name: e.merchant ?? e.category?.name ?? "Recurring expense", date: d.toISOString(), amount: e.amount.toString(), mode: e.recurrenceAskFirst ? "ASK" : "AUTO", link: "/money/expenses" });
    }
    try {
      for (const r of await this.receivables.list(userId, {})) {
        if (!r.expectedReturnAt || r.status === "CANCELLED" || r.status === "FULLY_RETURNED") continue;
        const d = new Date(r.expectedReturnAt);
        if (d.getTime() <= end && d.getTime() >= utcDay(now).getTime() - 30 * DAY_MS) {
          upcoming.push({ kind: "RECEIVABLE", id: r.id, name: `${r.person} returns`, date: r.expectedReturnAt, amount: r.outstandingAmount, mode: "ASK", link: `/money/receivables?id=${r.id}` });
        }
      }
    } catch {
      /* receivables are optional for the overview */
    }
    upcoming.sort((a, b) => a.date.localeCompare(b.date));
    return { schedules, upcoming };
  }
}
