import { BadRequestException, Injectable, NotFoundException, Optional } from "@nestjs/common";
import { PrismaService } from "../prisma/prisma.service";
import { LoansService } from "../loans/loans.service";
import { InsuranceService } from "../insurance/insurance.service";
import { GoalsService } from "../goals/goals.service";
import { ExpensesService } from "../expenses/expenses.service";
import { BusinessService } from "../business/business.service";
import { DocumentsService } from "../documents/documents.service";
import { IncomeService } from "../income/income.service";
import { AlertSeverity, AlertType, Prisma } from "@wealthos/db";
import { ActionVerb, ActInput, ScheduleRunnerService } from "../schedules/schedule-runner.service";
import { LoanPaymentService } from "../loans/loan-payment.service";

interface AlertCandidate {
  type: AlertType;
  severity: AlertSeverity;
  title: string;
  message: string;
  dedupeKey: string;
  dueDate?: Date;
  // Action Center (optional): what the notification can do and where it links.
  actionKind?: string;
  actionPayload?: Prisma.InputJsonValue;
  entityType?: string;
  entityId?: string;
  link?: string;
}

// A user budget for a category: alert at 80 % (warning) and 100 % (critical) of it.
const BUDGET_WARNING_SHARE = 0.8;
// A policy whose renewal date passed more than this many days ago is treated as lapsed / handled
// elsewhere and stops raising the "renews soon" alert.
const LAPSED_RENEWAL_GRACE_DAYS = 60;

// BUDGET_OVERSPEND was previously a single hardcoded ₹15,000 absolute rupee figure —
// the audit correctly flagged this as meaning very different things for a ₹40k/month
// earner vs. a ₹4L/month earner. Now expressed as a percentage of the user's own
// IncomeService.monthlyForecast(), consistent with how DEBT_STRESS's threshold and
// DashboardService's own WANT-overspend insight are already expressed as percentages
// of income rather than fixed rupee amounts.
const OVERSPEND_WARNING_PERCENT_OF_INCOME = 0.2; // 20% of monthly income in a single WANT category
const OVERSPEND_CRITICAL_PERCENT_OF_INCOME = 0.3; // 30%+ escalates to CRITICAL, mirroring DEBT_STRESS's two-tier severity
// Fallback for users with no income logged yet (monthlyForecast() === 0), so the rule
// doesn't simply go silent for them — preserves the previous fixed-threshold behavior
// as a floor rather than replacing it outright.
const OVERSPEND_FALLBACK_WARNING_THRESHOLD = 15000;
const OVERSPEND_FALLBACK_CRITICAL_THRESHOLD = 22500;

// Days-until-due at or below which EMI_DUE escalates from INFO to WARNING — new
// severity tiering, mirroring the WARNING/CRITICAL pattern already used elsewhere in
// this file (DEBT_STRESS, GOAL_DELAY) so "due very soon" reads as more urgent than
// "due sometime in the next week."
const EMI_DUE_WARNING_WITHIN_DAYS = 2;

// Clamps `day` to the last real day of the target month when it overflows (e.g. a loan
// started on the 31st, evaluated against a 30- or 28/29-day month). JS's
// `new Date(year, month, day)` silently rolls an out-of-range day into the *next*
// month (e.g. `new Date(2026, 3, 31)` becomes May 1, not April 30) — previously this
// could push an EMI's "next due" date a full month off from what the user actually
// agreed to pay on.
function dateForDayInMonth(year: number, month: number, day: number): Date {
  const daysInMonth = new Date(year, month + 1, 0).getDate();
  return new Date(year, month, Math.min(day, daysInMonth));
}

// A deterministic, rules-based alerts engine — every alert here traces to a concrete
// threshold on the user's own data (renewal dates, EMI schedules, goal math, spend
// deltas). No ML/LLM involved, intentionally, so every alert is explainable.
@Injectable()
export class AlertsService {
  constructor(
    private prisma: PrismaService,
    private loansService: LoansService,
    private insuranceService: InsuranceService,
    private goalsService: GoalsService,
    private expensesService: ExpensesService,
    private businessService: BusinessService,
    private documentsService: DocumentsService,
    private incomeService: IncomeService,
    @Optional() private schedules?: ScheduleRunnerService,
    @Optional() private loanPayments?: LoanPaymentService,
  ) {}

  // Dismissed, snoozed (until their date) and completed alerts are hidden from the list.
  async list(userId: string, unreadOnly = false) {
    const now = new Date();
    return this.prisma.client.alert.findMany({
      where: {
        userId,
        ...(unreadOnly ? { isRead: false } : {}),
        dismissedAt: null,
        resolvedAt: null,
        OR: [{ snoozedUntil: null }, { snoozedUntil: { lte: now } }],
      },
      orderBy: [{ isRead: "asc" }, { dueDate: "asc" }, { createdAt: "desc" }],
    });
  }

  async markRead(userId: string, id: string) {
    return this.prisma.client.alert.updateMany({ where: { id, userId }, data: { isRead: true } });
  }

  async markAllRead(userId: string) {
    return this.prisma.client.alert.updateMany({ where: { userId, isRead: false }, data: { isRead: true } });
  }

  // SOFT dismiss: previously the row was deleted, so the next refresh re-created it from the same
  // dedupeKey and the alert came straight back. Now it stays dismissed while its condition lasts.
  async dismiss(userId: string, id: string) {
    return this.prisma.client.alert.updateMany({ where: { id, userId }, data: { dismissedAt: new Date(), isRead: true } });
  }

  async snooze(userId: string, id: string, days: number) {
    if (!Number.isFinite(days) || days < 1 || days > 30) throw new BadRequestException("Snooze for 1 to 30 days");
    const until = new Date(Date.now() + days * 86_400_000);
    return this.prisma.client.alert.updateMany({ where: { id, userId }, data: { snoozedUntil: until } });
  }

  /**
   * Action Center: one button on a notification → one existing service call (see
   * ScheduleRunnerService.act). On success the alert is marked done and disappears.
   */
  async act(userId: string, id: string, verb: ActionVerb, input: ActInput = {}) {
    const alert = await this.prisma.client.alert.findFirst({ where: { id, userId } });
    if (!alert) throw new NotFoundException("Notification not found");
    if (alert.resolvedAt) throw new BadRequestException("This was already handled.");
    if (!alert.actionKind) throw new BadRequestException("This notification has no actions.");
    const payload = (alert.actionPayload ?? {}) as Record<string, unknown>;
    let result: unknown;
    if (alert.actionKind === "EMI") {
      // Mark this month's EMI paid: reduces the loan's outstanding principal (no expense is created).
      if (!this.loanPayments || (verb !== "PAID" && verb !== "PAID_AMOUNT")) throw new BadRequestException(`"${verb}" is not available for this notification.`);
      result = await this.loanPayments.record(userId, String(payload.loanId), { period: String(payload.period), ...(verb === "PAID_AMOUNT" && input.amount ? { amount: input.amount } : {}), ...(input.date ? { paidAt: input.date } : {}) });
    } else if (alert.actionKind === "COACH_NUDGE") {
      // "Got it": the nudge is dismissed in the coach too, so it does not come back.
      await this.prisma.client.coachNudge.updateMany({ where: { id: String(payload.nudgeId), userId }, data: { dismissed: true } });
      result = { ok: true };
    } else {
      if (!this.schedules) throw new BadRequestException("This notification has no actions.");
      result = await this.schedules.act(userId, { actionKind: alert.actionKind, actionPayload: alert.actionPayload }, verb, input);
    }
    await this.prisma.client.alert.update({ where: { id: alert.id }, data: { resolvedAt: new Date(), isRead: true } });
    return { alertId: alert.id, verb, result };
  }

  // Used by refresh() to degrade gracefully: each of the 8 rules' data source is
  // independent of the others, so one upstream failure (e.g. a malformed record in a
  // single unrelated feature) should skip just that rule, not fail the entire refresh.
  // Alerts is surfaced inline on every dashboard load (DashboardService awaits
  // refresh()), so an all-or-nothing failure here would previously have been able to
  // silently take down the whole Dashboard too.
  private settled<T>(result: PromiseSettledResult<T>, fallback: T, ruleLabel: string): T {
    if (result.status === "fulfilled") return result.value;
    // eslint-disable-next-line no-console
    console.error(`[AlertsService] data source for "${ruleLabel}" failed — skipping that rule for this refresh.`, result.reason);
    return fallback;
  }

  // PERFORMANCE: a full refresh runs ~9 queries plus an upsert per alert. The alerts bell (every page)
  // and the dashboard both trigger it on load, so with years of data it was the slowest part of
  // opening the app. Two guards, neither of which changes the rules themselves:
  //   1. single-flight: concurrent callers for one user share ONE run instead of racing duplicates;
  //   2. optional `maxAgeMs`: callers that only need "reasonably fresh" alerts (page loads) skip the
  //      recompute when the last run finished recently and just read the stored alerts.
  // `refresh(userId)` with no options always recomputes, exactly as before.
  private readonly lastRefreshAt = new Map<string, number>();
  private readonly inFlightRefresh = new Map<string, Promise<Awaited<ReturnType<AlertsService["list"]>>>>();

  // Re-runs every rule and upserts alerts by dedupeKey, so calling this repeatedly
  // (e.g. on dashboard load) never creates duplicates and naturally clears alerts whose
  // underlying condition no longer holds (those rows are pruned at the end).
  async refresh(userId: string, opts: { maxAgeMs?: number } = {}) {
    const running = this.inFlightRefresh.get(userId);
    if (running) return running;

    const last = this.lastRefreshAt.get(userId);
    if (opts.maxAgeMs && last !== undefined && Date.now() - last < opts.maxAgeMs) {
      return this.list(userId);
    }

    const run = this.runRefresh(userId)
      .then((result) => {
        if (this.lastRefreshAt.size > 5000) this.lastRefreshAt.clear();
        this.lastRefreshAt.set(userId, Date.now());
        return result;
      })
      .finally(() => {
        this.inFlightRefresh.delete(userId);
      });
    this.inFlightRefresh.set(userId, run);
    return run;
  }

  private async runRefresh(userId: string) {
    const candidates: AlertCandidate[] = [];
    const now = new Date();
    const today = new Date(now.getFullYear(), now.getMonth(), now.getDate());

    const results = await Promise.allSettled([
      this.insuranceService.upcomingRenewals(userId, 30),
      this.loansService.list(userId),
      this.loansService.debtSummary(userId),
      this.goalsService.list(userId),
      this.expensesService.detectSubscriptions(userId),
      this.expensesService.categoryBreakdown(userId),
      this.documentsService.expiringSoon(userId, 30),
      this.businessService.upcomingObligationsForUser(userId, 14),
      this.incomeService.monthlyForecast(userId),
      // Wrapped so a missing table / mock can only skip these rules, never fail the refresh.
      (async () => this.prisma.client.budget.findMany({ where: { userId } }))(),
      (async () => (this.schedules ? this.schedules.actionCandidates(userId, now) : []))(),
      (async () =>
        this.prisma.client.coachNudge.findMany({
          where: { userId, dismissed: false, createdAt: { gte: new Date(now.getTime() - 30 * 86_400_000) } },
          orderBy: { createdAt: "desc" },
          take: 10,
        }))(),
    ]);

    const [
      renewalsResult,
      loansResult,
      debtSummaryResult,
      goalsResult,
      subscriptionsResult,
      breakdownResult,
      expiringDocsResult,
      obligationsResult,
      monthlyIncomeResult,
      budgetsResult,
      scheduleResult,
      nudgesResult,
    ] = results;

    const renewals = this.settled(renewalsResult, [], "INSURANCE_RENEWAL");
    const loans = this.settled(loansResult, [], "EMI_DUE");
    const debtSummary = this.settled(debtSummaryResult, null, "DEBT_STRESS");
    const goals = this.settled(goalsResult, [], "GOAL_DELAY");
    const subscriptions = this.settled(subscriptionsResult, [], "SUBSCRIPTION_RENEWAL");
    const breakdown = this.settled(breakdownResult, [], "BUDGET_OVERSPEND");
    const expiringDocs = this.settled(expiringDocsResult, [], "DOCUMENT_EXPIRY");
    const obligations = this.settled(obligationsResult, [], "BUSINESS_OBLIGATION_DUE");
    const monthlyIncome = this.settled(monthlyIncomeResult, 0, "BUDGET_OVERSPEND (income lookup)");
    const budgets = this.settled(budgetsResult, [], "BUDGET_OVERSPEND (budgets)");
    const scheduleCandidates: AlertCandidate[] = this.settled(scheduleResult, [], "ACTION_CENTER (schedules)");
    const nudges = this.settled(nudgesResult, [], "COACH_NUDGE");

    for (const policy of renewals) {
      // A renewal date far in the past means the policy lapsed or was renewed without the date
      // being updated: stop nagging "renews soon" forever (gap #6). A recently passed date is
      // shown as passed, not as upcoming.
      const daysPast = Math.floor((today.getTime() - policy.renewalDate.getTime()) / 86_400_000);
      if (daysPast > LAPSED_RENEWAL_GRACE_DAYS) continue;
      const passed = daysPast > 0;
      candidates.push({
        type: "INSURANCE_RENEWAL",
        severity: "WARNING",
        title: passed ? `${policy.provider} ${policy.type.toLowerCase()} renewal date has passed` : `${policy.provider} ${policy.type.toLowerCase()} policy renews soon`,
        message: passed
          ? `Renewal was due ${policy.renewalDate.toLocaleDateString("en-IN")}. If you renewed it, update the renewal date in Protect.`
          : `Renewal due ${policy.renewalDate.toLocaleDateString("en-IN")}. Premium: ₹${Number(policy.premiumAmount).toLocaleString("en-IN")}.`,
        link: `/protect?policy=${policy.id}`,
        entityType: "INSURANCE_POLICY",
        entityId: policy.id,
        dedupeKey: `insurance-renewal-${policy.id}`,
        dueDate: policy.renewalDate,
      });
    }

    for (const loan of loans) {
      // A loan that is paid off (nothing outstanding) or past its tenure has no EMI due (gap #5).
      const outstanding = (loan as { outstandingPrincipal?: unknown }).outstandingPrincipal;
      if (outstanding !== undefined && outstanding !== null && Number(outstanding) <= 0) continue;
      const tenure = (loan as { tenureMonths?: number }).tenureMonths;
      if (tenure) {
        const end = new Date(loan.startDate);
        end.setMonth(end.getMonth() + tenure);
        if (end < today) continue;
      }
      const dueDay = loan.startDate.getDate();
      let nextDue = dateForDayInMonth(now.getFullYear(), now.getMonth(), dueDay);
      // Both sides are midnight-normalized before comparing. The previous version
      // compared `nextDue` (always midnight) against `now` (still carrying a
      // time-of-day) — on the due date itself, midnight is always "less than" the
      // current moment, so an EMI due *today* was incorrectly rolled forward a full
      // month and never surfaced a "due today" alert.
      if (nextDue < today) {
        nextDue = dateForDayInMonth(now.getFullYear(), now.getMonth() + 1, dueDay);
      }
      const daysUntilDue = Math.round((nextDue.getTime() - today.getTime()) / (24 * 3600 * 1000));
      if (daysUntilDue <= 7) {
        const period = `${nextDue.getFullYear()}-${String(nextDue.getMonth() + 1).padStart(2, "0")}`;
        // Already marked paid for that month → nothing to remind about.
        if (this.loanPayments && (await this.loanPayments.isPaid(loan.id, period).catch(() => false))) continue;
        candidates.push({
          type: "EMI_DUE",
          severity: daysUntilDue <= EMI_DUE_WARNING_WITHIN_DAYS ? "WARNING" : "INFO",
          title: `${loan.lender} EMI due soon`,
          message: `₹${Number(loan.emiAmount).toLocaleString("en-IN")} due ${nextDue.toLocaleDateString("en-IN")}.`,
          dedupeKey: `emi-due-${loan.id}-${nextDue.getFullYear()}-${nextDue.getMonth()}`,
          dueDate: nextDue,
          ...(this.loanPayments ? { actionKind: "EMI", actionPayload: { loanId: loan.id, period, amount: String(loan.emiAmount) }, entityType: "LOAN", entityId: loan.id } : {}),
          link: "/money/loans",
        });
      }
    }

    if (debtSummary && debtSummary.debtStressScore > 40) {
      candidates.push({
        type: "DEBT_STRESS",
        severity: debtSummary.debtStressScore > 60 ? "CRITICAL" : "WARNING",
        title: "EMI load is high relative to income",
        message: `Total EMIs are ${debtSummary.debtStressScore}% of monthly income, based on current loans and income logged.`,
        dedupeKey: "debt-stress",
      });
    }

    for (const goal of goals) {
      if (goal.probabilityOfSuccess !== "ON_TRACK") {
        candidates.push({
          type: "GOAL_DELAY",
          severity: goal.probabilityOfSuccess === "OFF_TRACK" ? "CRITICAL" : "WARNING",
          title: `"${goal.name}" goal may be delayed`,
          message: `Current contribution is below the ₹${Number(goal.requiredMonthlyContribution).toLocaleString("en-IN")}/month needed to reach this goal by its target date.`,
          dedupeKey: `goal-delay-${goal.id}`,
        });
      }
    }

    for (const sub of subscriptions) {
      candidates.push({
        type: "SUBSCRIPTION_RENEWAL",
        severity: "INFO",
        title: `Recurring charge detected: ${sub.merchant}`,
        message: `Seen ${sub.occurrences} times recently, averaging ₹${sub.averageAmount.toFixed(0)}. Review if still needed.`,
        dedupeKey: `subscription-${sub.merchant}`,
      });
    }

    // Income-relative overspend threshold (see constants above), with an absolute-₹
    // fallback for users with no income logged. Previously `.find()` meant only ever
    // one over-threshold WANT category could ever produce an alert in a single refresh
    // — changed to `.filter()` so a user overspending across several WANT categories
    // sees all of them (each already has a distinct dedupeKey via categoryId, so this
    // was always structurally supported, just never exercised).
    const warningThreshold =
      monthlyIncome > 0 ? monthlyIncome * OVERSPEND_WARNING_PERCENT_OF_INCOME : OVERSPEND_FALLBACK_WARNING_THRESHOLD;
    const criticalThreshold =
      monthlyIncome > 0 ? monthlyIncome * OVERSPEND_CRITICAL_PERCENT_OF_INCOME : OVERSPEND_FALLBACK_CRITICAL_THRESHOLD;

    // Categories with a user-set monthly budget are judged against THAT budget (gap #9): warning
    // at 80 %, critical at 100 %. Categories without a budget keep the original income-based rule.
    const budgetByCategory = new Map(budgets.map((b) => [b.categoryId, Number(b.monthlyAmount)]));
    for (const cat of breakdown) {
      const limit = budgetByCategory.get(cat.categoryId);
      if (!limit || limit <= 0) continue;
      if (cat.total < limit * BUDGET_WARNING_SHARE) continue;
      const over = cat.total >= limit;
      candidates.push({
        type: "BUDGET_OVERSPEND",
        severity: over ? "CRITICAL" : "WARNING",
        title: over ? `${cat.name} is over budget this month` : `${cat.name} is close to its budget`,
        message: `₹${cat.total.toLocaleString("en-IN")} of your ₹${limit.toLocaleString("en-IN")} budget (${Math.round((cat.total / limit) * 100)}%).`,
        dedupeKey: `budget-overspend-${cat.categoryId}-${now.getFullYear()}-${now.getMonth()}`,
        link: "/money/expenses",
      });
    }

    const overspentWantCategories = breakdown.filter((b) => b.type === "WANT" && b.total > warningThreshold && !budgetByCategory.has(b.categoryId));
    for (const cat of overspentWantCategories) {
      candidates.push({
        type: "BUDGET_OVERSPEND",
        severity: cat.total > criticalThreshold ? "CRITICAL" : "WARNING",
        title: `${cat.name} spending is elevated this month`,
        message:
          monthlyIncome > 0
            ? `₹${cat.total.toLocaleString("en-IN")} spent in ${cat.name} so far this month — over ${Math.round(OVERSPEND_WARNING_PERCENT_OF_INCOME * 100)}% of your monthly income.`
            : `₹${cat.total.toLocaleString("en-IN")} spent in ${cat.name} so far this month.`,
        dedupeKey: `budget-overspend-${cat.categoryId}-${now.getFullYear()}-${now.getMonth()}`,
      });
    }

    for (const doc of expiringDocs) {
      // Defensive: expiringSoon()'s own `where` clause already filters to non-null
      // expiryDate at the DB level, but Prisma's generated TS type still allows
      // `Date | null` here since it can't statically prove that. Guarding explicitly
      // means a contract violation in Documents can't crash Alerts.
      if (!doc.expiryDate) continue;
      candidates.push({
        type: "DOCUMENT_EXPIRY",
        severity: "WARNING",
        title: `${doc.fileName} is expiring soon`,
        message: `This ${doc.category.toLowerCase().replace(/_/g, " ")} document expires ${doc.expiryDate.toLocaleDateString("en-IN")}.`,
        dedupeKey: `document-expiry-${doc.id}`,
        dueDate: doc.expiryDate,
      });
    }

    for (const obligation of obligations) {
      candidates.push({
        type: "BUSINESS_OBLIGATION_DUE",
        severity: "WARNING",
        title: `${obligation.title} due soon (${obligation.business.name})`,
        message: `Due ${obligation.dueDate.toLocaleDateString("en-IN")}${obligation.amount ? ` · ₹${Number(obligation.amount).toLocaleString("en-IN")}` : ""}.`,
        dedupeKey: `business-obligation-${obligation.id}`,
        dueDate: obligation.dueDate,
      });
    }

    // Parallelized: each upsert targets an independent (userId, dedupeKey) row, so
    // there's no ordering dependency between them. The previous sequential
    // `for...await` loop issued one DB round-trip at a time for every candidate.
    candidates.push(...scheduleCandidates);

    // Coach nudges (computed by the 08:00 proactive scan) now reach the user in the Action Center.
    for (const n of nudges) {
      candidates.push({
        type: "COACH_NUDGE",
        severity: n.severity === "CRITICAL" ? "CRITICAL" : n.severity === "WARNING" ? "WARNING" : "INFO",
        title: "From your coach",
        message: n.message,
        dedupeKey: `coach-nudge-${n.id}`,
        actionKind: "COACH_NUDGE",
        actionPayload: { nudgeId: n.id },
        link: "/ai-agent",
      });
    }

    // The update never touches isRead / dismissedAt / snoozedUntil / resolvedAt, so whatever the
    // user did with a notification survives every refresh.
    await Promise.all(
      candidates.map((c) =>
        this.prisma.client.alert.upsert({
          where: { userId_dedupeKey: { userId, dedupeKey: c.dedupeKey } },
          create: { ...c, userId },
          update: {
            title: c.title,
            message: c.message,
            severity: c.severity,
            dueDate: c.dueDate,
            ...(c.actionKind !== undefined ? { actionKind: c.actionKind, actionPayload: c.actionPayload, entityType: c.entityType, entityId: c.entityId } : {}),
            ...(c.link !== undefined ? { link: c.link } : {}),
          },
        }),
      ),
    );

    // Prune alerts whose dedupeKey no longer matches an active condition (excluding
    // ones the user already read, so acknowledged history isn't silently deleted).
    const activeDedupeKeys = candidates.map((c) => c.dedupeKey);
    await this.prisma.client.alert.deleteMany({
      where: { userId, isRead: false, dedupeKey: { notIn: activeDedupeKeys } },
    });
    // Dismissed / completed alerts are kept only while their condition is still live; once it is
    // gone they are cleared, so a NEW occurrence later shows up again.
    await this.prisma.client.alert.deleteMany({
      where: { userId, dedupeKey: { notIn: activeDedupeKeys }, OR: [{ dismissedAt: { not: null } }, { resolvedAt: { not: null } }] },
    });

    return this.list(userId);
  }
}
