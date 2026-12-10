import { BadRequestException, ConflictException, Injectable, Logger, NotFoundException } from "@nestjs/common";
import { InsurancePolicy, Prisma } from "@wealthos/db";
import { PrismaService } from "../prisma/prisma.service";
import { isUniqueViolation } from "../common/utils/prisma-errors.util";
import { InsurancePremiumService } from "./insurance-premium.service";
import {
  INSURANCE_PREMIUM_SOURCE,
  PremiumFrequency,
  PremiumScheduleSpec,
  isSchedulableFrequency,
  nextPremiumDueDate,
  premiumDueDates,
  premiumPeriodKey,
} from "./insurance-premium.util";
import { PremiumPeriodActionDto, PremiumScheduleDto } from "./dto/premium-schedule.dto";

const DAY_MS = 86_400_000;
const MATCH_WINDOW_DAYS = 20; // a manual premium within ±20 days of the due date may be "the same one"
const MATCH_AMOUNT_TOLERANCE = 0.02; // ±2 %
const INSURANCE_WORDS = /insurance|premium|policy|lic\b|mediclaim/i;
const utcDay = (d: Date) => new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()));

export type PremiumPeriodState = "POSTED" | "LINKED" | "SKIPPED" | "NOT_TRACKED" | "PENDING" | "DUE" | "UPCOMING" | "BEFORE_TRACKING";

export interface PremiumPeriodView {
  periodKey: string;
  dueDate: string;
  amount: string;
  state: PremiumPeriodState;
  expense: { id: string; amount: string; spentAt: string; categoryName: string | null } | null;
  candidates: Array<{ id: string; amount: string; spentAt: string; merchant: string | null; categoryName: string | null }>;
  notes: string | null;
}

export interface PremiumRunItem {
  userId: string;
  policyId: string;
  periodKey: string;
  dueDate: Date;
  outcome: "POSTED" | "LINKED" | "PENDING" | "POSSIBLE_DUPLICATE";
  expenseId: string | null;
}

/**
 * Insurance premium SCHEDULE (Protect). Everything that writes money goes through
 * InsurancePremiumService.recordPremium() — the one idempotent path that creates the premium
 * Expense (unique per user + policy + period) — so the schedule adds no second way to create an
 * expense and cannot double-count.
 *
 * Safety rules (see the design doc):
 *  - premiumMode OFF (every existing policy) = nothing happens.
 *  - The runner never posts a period due before premiumTrackFrom (the day the schedule was set up),
 *    so history is never back-filled. Past periods are only ever LINKED to an existing manual
 *    expense (its three source fields are set; amount, date and category are untouched) or created
 *    when the user explicitly chooses "Add it now".
 *  - InsurancePremiumEvent remembers what the schedule did, so a premium the user deleted in
 *    Expenses is not silently re-created, and a skipped period stays skipped.
 *  - Before an automatic post, an unlinked look-alike expense blocks it and asks the user instead.
 */
@Injectable()
export class InsurancePremiumScheduleService {
  private readonly logger = new Logger(InsurancePremiumScheduleService.name);

  constructor(
    private prisma: PrismaService,
    private premiums: InsurancePremiumService,
  ) {}

  // --- reading ---------------------------------------------------------------------------------

  private async owned(userId: string, policyId: string): Promise<InsurancePolicy> {
    const policy = await this.prisma.client.insurancePolicy.findFirst({ where: { id: policyId, userId } });
    if (!policy) throw new NotFoundException("Policy not found");
    return policy;
  }

  private specOf(p: InsurancePolicy): PremiumScheduleSpec | null {
    if (!p.premiumStartDate || !isSchedulableFrequency(p.premiumFrequency)) return null;
    return { frequency: p.premiumFrequency as PremiumFrequency, startDate: p.premiumStartDate, dueDay: p.premiumDueDay, endDate: p.policyEndDate };
  }

  private async amountHistory(policyId: string) {
    return this.prisma.client.insurancePremiumChange.findMany({ where: { policyId }, orderBy: { effectiveFrom: "asc" }, select: { effectiveFrom: true, amount: true } });
  }

  private amountFor(history: Array<{ effectiveFrom: Date; amount: Prisma.Decimal }>, date: Date, fallback: Prisma.Decimal): Prisma.Decimal {
    let amount: Prisma.Decimal | null = null;
    for (const h of history) if (h.effectiveFrom.getTime() <= date.getTime()) amount = h.amount;
    return amount ?? history[0]?.amount ?? fallback;
  }

  async getSchedule(userId: string, policyId: string, now: Date = new Date()) {
    const p = await this.owned(userId, policyId);
    const spec = this.specOf(p);
    const next = spec && p.premiumMode !== "OFF" ? nextPremiumDueDate(spec, now) : null;
    const [paidThisYear, conflicts] = await Promise.all([
      this.prisma.client.expense.aggregate({
        where: { userId, sourceType: INSURANCE_PREMIUM_SOURCE, sourceId: p.id, spentAt: { gte: new Date(Date.UTC(now.getUTCFullYear(), 0, 1)) } },
        _sum: { amount: true },
      }),
      this.recurringConflicts(userId, p),
    ]);
    return {
      policyId: p.id,
      mode: p.premiumMode,
      frequency: p.premiumFrequency,
      schedulable: isSchedulableFrequency(p.premiumFrequency),
      amount: p.premiumAmount.toString(),
      policyStartDate: p.policyStartDate?.toISOString() ?? null,
      policyEndDate: p.policyEndDate?.toISOString() ?? null,
      premiumStartDate: p.premiumStartDate?.toISOString() ?? null,
      premiumDueDay: p.premiumDueDay,
      trackFrom: p.premiumTrackFrom?.toISOString() ?? null,
      categoryId: p.premiumCategoryId,
      paymentMethod: p.premiumPaymentMethod,
      autoRollRenewal: p.autoRollRenewal,
      nextDueDate: next?.toISOString() ?? null,
      nextAmount: next ? this.amountFor(await this.amountHistory(p.id), next, p.premiumAmount).toString() : null,
      paidThisYear: (paidThisYear._sum.amount ?? new Prisma.Decimal(0)).toString(),
      recurringConflicts: conflicts,
    };
  }

  /**
   * An Expense that is itself set to REPEAT in Expenses and looks like this policy's premium. If one is
   * active, an AUTO premium schedule would post the same premium twice, so AUTO is refused until the
   * user stops that repeat (ASK mode is allowed: nothing is posted without a tap).
   */
  async recurringConflicts(userId: string, p: InsurancePolicy) {
    const templates = await this.prisma.client.expense.findMany({
      where: { userId, recurrenceActive: true, sourceType: null },
      include: { category: { select: { name: true } } },
      take: 200,
    });
    const premium = Number(p.premiumAmount);
    const provider = p.provider.toLowerCase();
    return templates
      .filter((t) => {
        const amountClose = premium > 0 && Math.abs(Number(t.amount) - premium) <= premium * MATCH_AMOUNT_TOLERANCE;
        const looksLike = INSURANCE_WORDS.test(t.category?.name ?? "") || INSURANCE_WORDS.test(t.merchant ?? "") || (!!t.merchant && t.merchant.toLowerCase().includes(provider));
        return amountClose && looksLike;
      })
      .map((t) => ({ expenseId: t.id, merchant: t.merchant, amount: t.amount.toString(), recurrence: t.recurrence, categoryName: t.category?.name ?? null }));
  }

  /** Every period from the first due date up to the next upcoming one (newest first, at most 36). */
  async periods(userId: string, policyId: string, now: Date = new Date()): Promise<PremiumPeriodView[]> {
    const p = await this.owned(userId, policyId);
    const spec = this.specOf(p);
    if (!spec) return [];
    const freq = spec.frequency;
    const past = premiumDueDates(spec, spec.startDate, now);
    const upcoming = p.premiumMode !== "OFF" ? nextPremiumDueDate(spec, new Date(now.getTime() + DAY_MS)) : null;
    const dates = [...past.slice(-35), ...(upcoming ? [upcoming] : [])];
    if (dates.length === 0) return [];

    const [events, linked, history] = await Promise.all([
      this.prisma.client.insurancePremiumEvent.findMany({ where: { policyId } }),
      this.prisma.client.expense.findMany({
        where: { userId, sourceType: INSURANCE_PREMIUM_SOURCE, sourceId: p.id },
        include: { category: { select: { name: true } } },
      }),
      this.amountHistory(p.id),
    ]);
    const eventByKey = new Map(events.map((e) => [e.periodKey, e]));
    const linkedByKey = new Map(linked.map((e) => [e.sourceReference ?? "", e]));
    const trackFrom = p.premiumTrackFrom ? utcDay(p.premiumTrackFrom).getTime() : null;

    // Candidate manual expenses for the periods that have no expense yet (one query for the window).
    const open = dates.filter((d) => !linkedByKey.has(premiumPeriodKey(freq, d)) && d.getTime() <= now.getTime());
    const candidates = open.length
      ? await this.lookAlikes(userId, p, new Date(open[0].getTime() - MATCH_WINDOW_DAYS * DAY_MS), new Date(open[open.length - 1].getTime() + MATCH_WINDOW_DAYS * DAY_MS))
      : [];

    return dates
      .map((d): PremiumPeriodView => {
        const key = premiumPeriodKey(freq, d);
        const ev = eventByKey.get(key);
        const exp = linkedByKey.get(key);
        const amount = this.amountFor(history, d, p.premiumAmount);
        let state: PremiumPeriodState;
        if (exp) state = ev?.status === "LINKED" ? "LINKED" : "POSTED";
        else if (ev) state = ev.status as PremiumPeriodState;
        else if (d.getTime() > now.getTime()) state = "UPCOMING";
        else if (trackFrom === null || d.getTime() < trackFrom) state = "BEFORE_TRACKING";
        else state = "DUE";
        const near = !exp
          ? candidates.filter((c) => Math.abs(c.spentAt.getTime() - d.getTime()) <= MATCH_WINDOW_DAYS * DAY_MS && this.amountClose(c.amount, amount))
          : [];
        return {
          periodKey: key,
          dueDate: d.toISOString(),
          amount: amount.toString(),
          state,
          expense: exp ? { id: exp.id, amount: exp.amount.toString(), spentAt: exp.spentAt.toISOString(), categoryName: exp.category?.name ?? null } : null,
          candidates: near.map((c) => ({ id: c.id, amount: c.amount.toString(), spentAt: c.spentAt.toISOString(), merchant: c.merchant, categoryName: c.category?.name ?? null })),
          notes: ev?.notes ?? null,
        };
      })
      .reverse();
  }

  private amountClose(a: Prisma.Decimal | number, b: Prisma.Decimal | number) {
    const x = Number(a);
    const y = Number(b);
    return y > 0 && Math.abs(x - y) <= y * MATCH_AMOUNT_TOLERANCE;
  }

  /** Unlinked expenses in a date window that look like an insurance premium of this policy. */
  private async lookAlikes(userId: string, p: InsurancePolicy, from: Date, to: Date) {
    const rows = await this.prisma.client.expense.findMany({
      where: { userId, sourceType: null, flowType: "EXPENSE", spentAt: { gte: from, lte: to } },
      include: { category: { select: { name: true } } },
      orderBy: { spentAt: "asc" },
      take: 500,
    });
    const provider = p.provider.toLowerCase();
    return rows.filter(
      (e) =>
        INSURANCE_WORDS.test(e.category?.name ?? "") ||
        INSURANCE_WORDS.test(e.merchant ?? "") ||
        INSURANCE_WORDS.test(e.notes ?? "") ||
        (!!e.merchant && e.merchant.toLowerCase().includes(provider)) ||
        (p.premiumCategoryId !== null && e.categoryId === p.premiumCategoryId),
    );
  }

  // --- writing ---------------------------------------------------------------------------------

  async setSchedule(userId: string, policyId: string, dto: PremiumScheduleDto, now: Date = new Date()) {
    const p = await this.owned(userId, policyId);
    const frequency = dto.frequency ?? p.premiumFrequency;
    if (dto.mode !== "OFF" && !isSchedulableFrequency(frequency)) {
      throw new BadRequestException(`A ${frequency.toLowerCase()} premium cannot be scheduled. Choose monthly, quarterly, yearly, weekly or one-time.`);
    }
    const start = dto.premiumStartDate ? new Date(dto.premiumStartDate) : p.premiumStartDate;
    if (dto.mode !== "OFF" && !start) throw new BadRequestException("Choose the first premium due date.");
    const policyStart = dto.policyStartDate !== undefined ? (dto.policyStartDate ? new Date(dto.policyStartDate) : null) : p.policyStartDate;
    const policyEnd = dto.policyEndDate !== undefined ? (dto.policyEndDate ? new Date(dto.policyEndDate) : null) : p.policyEndDate;
    for (const [label, d] of [["premiumStartDate", start], ["policyStartDate", policyStart], ["policyEndDate", policyEnd]] as const) {
      if (d && Number.isNaN(d.getTime())) throw new BadRequestException(`Invalid ${label}`);
    }
    if (policyEnd && start && policyEnd.getTime() < start.getTime()) throw new BadRequestException("The last premium date cannot be before the first one.");
    if (policyStart && policyEnd && policyEnd.getTime() < policyStart.getTime()) throw new BadRequestException("The policy end date cannot be before its start date.");

    if (dto.categoryId) {
      const cat = await this.prisma.client.category.findFirst({ where: { id: dto.categoryId, OR: [{ ownerUserId: null }, { ownerUserId: userId }] } });
      if (!cat || cat.type === "SAVINGS") throw new BadRequestException("Choose a Need or Want category for premiums.");
    }
    if (dto.mode === "AUTO") {
      const conflicts = await this.recurringConflicts(userId, p);
      if (conflicts.length > 0) {
        throw new ConflictException({
          message: "This premium already repeats inside Expenses. Stop that repeat first (or use Ask me), so it is not counted twice.",
          conflicts,
        });
      }
    }

    // Tracking starts the day a schedule is switched on and never moves earlier.
    const turningOn = p.premiumMode === "OFF" && dto.mode !== "OFF";
    const trackFrom = dto.mode === "OFF" ? p.premiumTrackFrom : turningOn || !p.premiumTrackFrom ? utcDay(now) : p.premiumTrackFrom;

    const amountChanged = dto.amount !== undefined && !new Prisma.Decimal(dto.amount).equals(p.premiumAmount);
    const history = await this.prisma.client.insurancePremiumChange.count({ where: { policyId } });

    const updated = await this.prisma.client.$transaction(async (tx) => {
      if (history === 0 && dto.mode !== "OFF") {
        // First schedule: remember the amount in force so far, from the first premium date.
        await tx.insurancePremiumChange.create({
          data: { userId, policyId, effectiveFrom: start ?? now, amount: p.premiumAmount, frequency: p.premiumFrequency, reason: "CREATED" },
        });
      }
      if (amountChanged) {
        const effectiveFrom = dto.amountEffectiveFrom ? new Date(dto.amountEffectiveFrom) : utcDay(now);
        if (Number.isNaN(effectiveFrom.getTime())) throw new BadRequestException("Invalid amountEffectiveFrom");
        await tx.insurancePremiumChange.create({
          data: { userId, policyId, effectiveFrom, amount: dto.amount as number, frequency, reason: new Prisma.Decimal(dto.amount as number).greaterThan(p.premiumAmount) ? "INCREASE" : "DECREASE" },
        });
      }
      return tx.insurancePolicy.update({
        where: { id: policyId },
        data: {
          premiumMode: dto.mode,
          premiumFrequency: frequency,
          ...(dto.amount !== undefined ? { premiumAmount: dto.amount } : {}),
          premiumStartDate: start,
          premiumDueDay: dto.premiumDueDay !== undefined ? dto.premiumDueDay : p.premiumDueDay,
          policyStartDate: policyStart,
          policyEndDate: policyEnd,
          premiumTrackFrom: trackFrom,
          ...(dto.categoryId !== undefined ? { premiumCategoryId: dto.categoryId } : {}),
          ...(dto.paymentMethod !== undefined ? { premiumPaymentMethod: dto.paymentMethod } : {}),
          ...(dto.autoRollRenewal !== undefined ? { autoRollRenewal: dto.autoRollRenewal } : {}),
        },
      });
    });
    return { policyId: updated.id, mode: updated.premiumMode, trackFrom: updated.premiumTrackFrom?.toISOString() ?? null };
  }

  /**
   * One period, one decision: PAID (record it now), ADD (create a past one on its due date),
   * LINK (attach an existing manual expense — only its three source fields change), UNLINK,
   * SKIP, NOT_TRACKED, or REOPEN (forget a skip / not-tracked decision).
   */
  async resolvePeriod(userId: string, policyId: string, periodKey: string, dto: PremiumPeriodActionDto, now: Date = new Date()) {
    const p = await this.owned(userId, policyId);
    const spec = this.specOf(p);
    if (!spec) throw new BadRequestException("Set up this policy's premium schedule first.");
    const dueDate = this.dueDateForKey(spec, periodKey, now);
    if (!dueDate) throw new BadRequestException("That period is not part of this policy's schedule.");
    const history = await this.amountHistory(p.id);
    const planned = this.amountFor(history, dueDate, p.premiumAmount);

    switch (dto.action) {
      case "PAID":
      case "ADD": {
        const paidAt = dto.paidAt ? new Date(dto.paidAt) : dto.action === "ADD" ? dueDate : now;
        if (Number.isNaN(paidAt.getTime())) throw new BadRequestException("Invalid paidAt");
        const amount = dto.amount ?? Number(planned);
        const r = await this.premiums.recordPremium(userId, p.id, { period: periodKey, paidAt: paidAt.toISOString(), amount });
        await this.upsertEvent(userId, p.id, periodKey, dueDate, r.created ? "POSTED" : "LINKED", r.expenseId, amount);
        await this.maybeRollRenewal(p, periodKey);
        return { periodKey, status: r.created ? "POSTED" : "LINKED", expenseId: r.expenseId, created: r.created };
      }
      case "LINK": {
        if (!dto.expenseId) throw new BadRequestException("Choose the expense to link.");
        const exp = await this.prisma.client.expense.findFirst({ where: { id: dto.expenseId, userId } });
        if (!exp) throw new NotFoundException("Expense not found");
        if (exp.sourceType) throw new BadRequestException("That expense is already linked to something else.");
        try {
          // Labels only: amount, date, category, payment method and notes are untouched.
          await this.prisma.client.expense.update({ where: { id: exp.id }, data: { sourceType: INSURANCE_PREMIUM_SOURCE, sourceId: p.id, sourceReference: periodKey } });
        } catch (err) {
          if (isUniqueViolation(err)) throw new ConflictException("This period already has a premium expense.");
          throw err;
        }
        await this.upsertEvent(userId, p.id, periodKey, dueDate, "LINKED", exp.id, Number(exp.amount));
        await this.maybeRollRenewal(p, periodKey);
        return { periodKey, status: "LINKED", expenseId: exp.id };
      }
      case "UNLINK": {
        const exp = await this.prisma.client.expense.findFirst({ where: { userId, sourceType: INSURANCE_PREMIUM_SOURCE, sourceId: p.id, sourceReference: periodKey } });
        if (!exp) throw new NotFoundException("No expense is linked to this period.");
        await this.prisma.client.expense.update({ where: { id: exp.id }, data: { sourceType: null, sourceId: null, sourceReference: null } });
        await this.prisma.client.insurancePremiumEvent.upsert({
          where: { policyId_periodKey: { policyId: p.id, periodKey } },
          create: { userId, policyId: p.id, periodKey, dueDate, status: "NOT_TRACKED", notes: "Unlinked by you" },
          update: { status: "NOT_TRACKED", expenseId: null, notes: "Unlinked by you" },
        });
        return { periodKey, status: "NOT_TRACKED", expenseId: exp.id };
      }
      case "SKIP":
      case "NOT_TRACKED": {
        const status = dto.action === "SKIP" ? "SKIPPED" : "NOT_TRACKED";
        const linked = await this.prisma.client.expense.findFirst({ where: { userId, sourceType: INSURANCE_PREMIUM_SOURCE, sourceId: p.id, sourceReference: periodKey }, select: { id: true } });
        if (linked) throw new BadRequestException("This period already has a premium expense. Unlink or delete it first.");
        await this.upsertEvent(userId, p.id, periodKey, dueDate, status, null, null, dto.notes);
        return { periodKey, status };
      }
      case "REOPEN": {
        await this.prisma.client.insurancePremiumEvent.deleteMany({ where: { policyId: p.id, periodKey, status: { in: ["SKIPPED", "NOT_TRACKED", "PENDING"] } } });
        return { periodKey, status: "OPEN" };
      }
    }
  }

  private dueDateForKey(spec: PremiumScheduleSpec, periodKey: string, now: Date): Date | null {
    const horizon = new Date(now.getTime() + 400 * DAY_MS);
    const dates = premiumDueDates(spec, spec.startDate, horizon);
    return dates.find((d) => premiumPeriodKey(spec.frequency, d) === periodKey) ?? null;
  }

  private async upsertEvent(
    userId: string,
    policyId: string,
    periodKey: string,
    dueDate: Date,
    status: "PENDING" | "POSTED" | "LINKED" | "SKIPPED" | "NOT_TRACKED",
    expenseId: string | null,
    amount: number | null,
    notes?: string | null,
  ) {
    await this.prisma.client.insurancePremiumEvent.upsert({
      where: { policyId_periodKey: { policyId, periodKey } },
      create: { userId, policyId, periodKey, dueDate, status, expenseId, amount, notes: notes ?? null },
      update: { status, expenseId, amount, ...(notes !== undefined ? { notes } : {}) },
    });
  }

  /** Optional: once the premium that covers the renewal date is recorded, move renewal on one year. */
  private async maybeRollRenewal(p: InsurancePolicy, periodKey: string) {
    if (!p.autoRollRenewal || !isSchedulableFrequency(p.premiumFrequency)) return;
    if (premiumPeriodKey(p.premiumFrequency as PremiumFrequency, p.renewalDate) !== periodKey) return;
    const next = new Date(p.renewalDate);
    next.setUTCFullYear(next.getUTCFullYear() + 1);
    await this.prisma.client.insurancePolicy.update({ where: { id: p.id }, data: { renewalDate: next } });
  }

  // --- the daily step --------------------------------------------------------------------------

  /** Handle every due, not-yet-handled period (from premiumTrackFrom on) for one user. */
  async runForUser(userId: string, now: Date = new Date()): Promise<PremiumRunItem[]> {
    const policies = await this.prisma.client.insurancePolicy.findMany({ where: { userId, premiumMode: { in: ["ASK", "AUTO"] }, premiumStartDate: { not: null } } });
    const out: PremiumRunItem[] = [];
    for (const p of policies) {
      const spec = this.specOf(p);
      if (!spec || !p.premiumTrackFrom) continue;
      const from = new Date(Math.max(utcDay(p.premiumTrackFrom).getTime(), utcDay(spec.startDate).getTime()));
      const due = premiumDueDates(spec, from, now, 60);
      if (due.length === 0) continue;
      const keys = due.map((d) => premiumPeriodKey(spec.frequency, d));
      const [events, linked, history] = await Promise.all([
        this.prisma.client.insurancePremiumEvent.findMany({ where: { policyId: p.id, periodKey: { in: keys } }, select: { periodKey: true } }),
        this.prisma.client.expense.findMany({ where: { userId, sourceType: INSURANCE_PREMIUM_SOURCE, sourceId: p.id, sourceReference: { in: keys } }, select: { id: true, sourceReference: true } }),
        this.amountHistory(p.id),
      ]);
      const handled = new Set([...events.map((e) => e.periodKey), ...linked.map((l) => l.sourceReference ?? "")]);
      for (const dueDate of due) {
        const periodKey = premiumPeriodKey(spec.frequency, dueDate);
        if (handled.has(periodKey)) continue;
        const amount = this.amountFor(history, dueDate, p.premiumAmount);
        try {
          const lookAlike = (await this.lookAlikes(userId, p, new Date(dueDate.getTime() - MATCH_WINDOW_DAYS * DAY_MS), new Date(dueDate.getTime() + MATCH_WINDOW_DAYS * DAY_MS))).find((e) =>
            this.amountClose(e.amount, amount),
          );
          if (lookAlike) {
            await this.upsertEvent(userId, p.id, periodKey, dueDate, "PENDING", null, Number(amount), `Possible duplicate of an expense on ${lookAlike.spentAt.toISOString().slice(0, 10)} (${lookAlike.id})`);
            out.push({ userId, policyId: p.id, periodKey, dueDate, outcome: "POSSIBLE_DUPLICATE", expenseId: lookAlike.id });
            continue;
          }
          if (p.premiumMode === "AUTO") {
            const r = await this.premiums.recordPremium(userId, p.id, { period: periodKey, paidAt: dueDate.toISOString(), amount: Number(amount) });
            await this.upsertEvent(userId, p.id, periodKey, dueDate, r.created ? "POSTED" : "LINKED", r.expenseId, Number(amount), r.created ? "Added automatically on the due date" : null);
            await this.maybeRollRenewal(p, periodKey);
            out.push({ userId, policyId: p.id, periodKey, dueDate, outcome: r.created ? "POSTED" : "LINKED", expenseId: r.expenseId });
          } else {
            await this.upsertEvent(userId, p.id, periodKey, dueDate, "PENDING", null, Number(amount));
            out.push({ userId, policyId: p.id, periodKey, dueDate, outcome: "PENDING", expenseId: null });
          }
        } catch (err) {
          if (isUniqueViolation(err)) continue; // a concurrent run handled it
          this.logger.error(`Premium schedule failed for policy ${p.id} period ${periodKey}: ${(err as Error).message}`);
        }
      }
    }
    return out;
  }

  async runAll(now: Date = new Date()) {
    const users = await this.prisma.client.insurancePolicy.findMany({ where: { premiumMode: { in: ["ASK", "AUTO"] } }, select: { userId: true }, distinct: ["userId"] });
    let handled = 0;
    for (const { userId } of users) {
      try {
        handled += (await this.runForUser(userId, now)).length;
      } catch (err) {
        this.logger.error(`Premium schedule run failed for user ${userId}: ${(err as Error).message}`);
      }
    }
    return { users: users.length, handled };
  }

  /** PENDING periods waiting for the user (Action Center). */
  async pending(userId: string) {
    const rows = await this.prisma.client.insurancePremiumEvent.findMany({
      where: { userId, status: "PENDING" },
      include: { policy: { select: { id: true, provider: true, type: true } } },
      orderBy: { dueDate: "asc" },
      take: 50,
    });
    return rows.map((r) => ({
      policyId: r.policyId,
      provider: r.policy.provider,
      type: r.policy.type,
      periodKey: r.periodKey,
      dueDate: r.dueDate,
      amount: r.amount?.toString() ?? null,
      possibleDuplicateOf: r.notes?.match(/\(([a-z0-9]+)\)$/i)?.[1] ?? null,
      notes: r.notes,
    }));
  }

  /** Premiums posted automatically in the last few days (for the "looks right?" notice). */
  async recentlyPosted(userId: string, sinceDays = 3, now: Date = new Date()) {
    return this.prisma.client.insurancePremiumEvent.findMany({
      where: { userId, status: "POSTED", notes: "Added automatically on the due date", updatedAt: { gte: new Date(now.getTime() - sinceDays * DAY_MS) } },
      include: { policy: { select: { provider: true, type: true } } },
      take: 20,
    });
  }

  /** Next due date of every scheduled policy (reminders, Upcoming strip). */
  async upcoming(userId: string, now: Date = new Date()) {
    const policies = await this.prisma.client.insurancePolicy.findMany({ where: { userId, premiumMode: { in: ["ASK", "AUTO"] }, premiumStartDate: { not: null } } });
    const out: Array<{ policyId: string; provider: string; type: string; mode: string; date: string; periodKey: string; amount: string }> = [];
    for (const p of policies) {
      const spec = this.specOf(p);
      if (!spec) continue;
      const next = nextPremiumDueDate(spec, now);
      if (!next) continue;
      const amount = this.amountFor(await this.amountHistory(p.id), next, p.premiumAmount);
      out.push({ policyId: p.id, provider: p.provider, type: p.type, mode: p.premiumMode, date: next.toISOString(), periodKey: premiumPeriodKey(spec.frequency, next), amount: amount.toString() });
    }
    return out;
  }
}
