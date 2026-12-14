import { Injectable, Optional } from "@nestjs/common";
import { PrismaService } from "../../../prisma/prisma.service";
import { LoansService } from "../../../loans/loans.service";
import { InvestmentsService } from "../../../investments/investments.service";
import {
  INVESTMENT_MERCHANT_KEYWORDS,
  LOAN_MERCHANT_KEYWORDS,
  RECONCILIATION_AMOUNT_TOLERANCE_FRACTION,
  RECONCILIATION_DATE_TOLERANCE_DAYS,
} from "../copilot-ingestion.constants";

export type TransactionKind = "EXPENSE" | "LOAN_EMI" | "INVESTMENT_CONTRIBUTION";

export interface LineClassification {
  transactionKind: TransactionKind;
  /** Set only for LOAN_EMI/INVESTMENT_CONTRIBUTION lines — null means "looks like an
   * EMI/contribution by merchant text, but couldn't be matched to a specific existing
   * Loan/Investment record" (still worth surfacing, see reconciliationNote). */
  matchedRecordId: string | null;
  reconciliationNote: string | null;
}

export interface ReconciliationFinding {
  type: "EMI_AMOUNT_MISMATCH" | "UNRECORDED_LOAN_PAYMENT" | "UNTRACKED_INVESTMENT_CONTRIBUTION" | "MISSING_EXPECTED_EMI";
  severity: "info" | "warning";
  message: string;
  loanId?: string;
  investmentId?: string;
  itemRawLine?: string;
}

export interface ReconciliationReport {
  findings: ReconciliationFinding[];
  loansChecked: number;
  investmentsChecked: number;
}

/** Notes that start with this mean "this payment is already in the app — skip it". The review card checks for it. */
export const ALREADY_RECORDED_PREFIX = "Already recorded:";
/** How far apart (days) a bank debit and the recorded instalment/premium may be (autopay debits often land 1-3 days late). */
const ALREADY_RECORDED_WINDOW_DAYS = 7;
const INSURANCE_MERCHANT_KEYWORDS = /\b(LIC|INSURANCE|INSURE|ASSURANCE|PREMIUM|POLICY)\b/i;

function daysBetween(a: Date, b: Date): number {
  return Math.abs((a.getTime() - b.getTime()) / (1000 * 60 * 60 * 24));
}

// Deterministic, rule-based cross-referencing — no AI call, consistent with the rest
// of this feature's "AI narrowly, deterministic code everywhere else" design. Two
// distinct jobs, both explicitly asked for:
//   1. Per-line classification (classifyLine) — called once per parsed statement line
//      during ingest() to annotate IngestionReviewItem.transactionKind and flag amount
//      mismatches against an existing Loan the line's merchant/amount plausibly
//      matches. This never blocks or auto-edits anything — purely informational,
//      surfaced through the same review-queue confidence/rationale mechanism every
//      other signal in this feature already uses.
//   2. Batch-level reconciliation (reconcileBatch) — called on demand (GET
//      /copilot-ingestion/batches/:id/reconciliation) to find the opposite direction of
//      mismatch: an existing Loan whose expected EMI never showed up anywhere in this
//      statement/batch at all. Computed live rather than cached on the batch row,
//      because it depends on the user's current Loan/Investment records, which can
//      change after the batch was created — a cached reconciliation result would go
//      stale the moment the user edits a loan.
@Injectable()
export class ReconciliationService {
  constructor(
    private loans: LoansService,
    private investments: InvestmentsService,
    // Optional so existing unit tests that build this service with only the two list services keep working.
    @Optional() private prisma?: PrismaService,
  ) {}

  /** Classifies a statement line (expense / loan EMI / investment contribution) and then checks whether the same
   * payment is ALREADY recorded in the app — a SIP instalment posted by Auto mode, a loan EMI already marked paid,
   * an insurance premium already posted. Such lines get a note starting with ALREADY_RECORDED_PREFIX so the review
   * card can tell the user to skip them. Read-only: nothing is created, changed or deleted here. */
  async classifyLine(
    userId: string,
    line: { merchantNormalized: string; amount: number; date: Date },
  ): Promise<LineClassification> {
    const base = await this.classifyLineBase(userId, line);
    if (!this.prisma) return base;
    try {
      return (await this.checkAlreadyRecorded(userId, line, base)) ?? base;
    } catch {
      return base; // best-effort: a failed lookup never blocks the import
    }
  }

  private async classifyLineBase(
    userId: string,
    line: { merchantNormalized: string; amount: number; date: Date },
  ): Promise<LineClassification> {
    if (LOAN_MERCHANT_KEYWORDS.test(line.merchantNormalized)) {
      const loans = await this.loans.list(userId);
      const matched = this.matchLoan(loans, line);
      if (matched) {
        const expected = Number(matched.emiAmount);
        const diffFraction = expected === 0 ? 1 : Math.abs(expected - line.amount) / expected;
        const note =
          diffFraction > RECONCILIATION_AMOUNT_TOLERANCE_FRACTION
            ? `Statement shows ₹${line.amount.toFixed(2)} but the recorded EMI for this loan (${matched.lender}) is ₹${expected.toFixed(2)} — worth checking for a rate change or missed update.`
            : `Matches the recorded EMI for ${matched.lender}.`;
        return { transactionKind: "LOAN_EMI", matchedRecordId: matched.id, reconciliationNote: note };
      }
      return {
        transactionKind: "LOAN_EMI",
        matchedRecordId: null,
        reconciliationNote: "Looks like a loan/EMI payment, but no matching Loan record was found in your account — consider adding it under Loans.",
      };
    }

    if (INVESTMENT_MERCHANT_KEYWORDS.test(line.merchantNormalized)) {
      const investments = await this.investments.list(userId);
      const matched = this.matchInvestment(investments, line);
      if (matched) {
        return {
          transactionKind: "INVESTMENT_CONTRIBUTION",
          matchedRecordId: matched.id,
          reconciliationNote: `Matches an existing investment record (${matched.name}).`,
        };
      }
      return {
        transactionKind: "INVESTMENT_CONTRIBUTION",
        matchedRecordId: null,
        reconciliationNote: "Looks like an investment/SIP contribution, but no matching Investment record was found — consider adding it under Investments so your portfolio stays in sync.",
      };
    }

    return { transactionKind: "EXPENSE", matchedRecordId: null, reconciliationNote: null };
  }

  async reconcileBatch(
    userId: string,
    batchItems: { rawLine: string; merchantNormalized: string; parsedAmount: number; parsedDate: Date; status: string }[],
  ): Promise<ReconciliationReport> {
    const [loans, investments] = await Promise.all([this.loans.list(userId), this.investments.list(userId)]);
    const findings: ReconciliationFinding[] = [];

    const loanLines = batchItems.filter((i) => LOAN_MERCHANT_KEYWORDS.test(i.merchantNormalized));
    const investmentLines = batchItems.filter((i) => INVESTMENT_MERCHANT_KEYWORDS.test(i.merchantNormalized));

    for (const line of loanLines) {
      const matched = this.matchLoan(loans, { merchantNormalized: line.merchantNormalized, amount: line.parsedAmount, date: line.parsedDate });
      if (!matched) {
        findings.push({
          type: "UNRECORDED_LOAN_PAYMENT",
          severity: "warning",
          message: `"${line.rawLine}" looks like a loan/EMI payment not matched to any recorded Loan.`,
          itemRawLine: line.rawLine,
        });
        continue;
      }
      const expected = Number(matched.emiAmount);
      const diffFraction = expected === 0 ? 1 : Math.abs(expected - line.parsedAmount) / expected;
      if (diffFraction > RECONCILIATION_AMOUNT_TOLERANCE_FRACTION) {
        findings.push({
          type: "EMI_AMOUNT_MISMATCH",
          severity: "warning",
          message: `EMI for ${matched.lender} was ₹${line.parsedAmount.toFixed(2)} in this statement but ₹${expected.toFixed(2)} is recorded.`,
          loanId: matched.id,
          itemRawLine: line.rawLine,
        });
      }
    }

    for (const line of investmentLines) {
      const matched = this.matchInvestment(investments, { merchantNormalized: line.merchantNormalized, amount: line.parsedAmount, date: line.parsedDate });
      if (!matched) {
        findings.push({
          type: "UNTRACKED_INVESTMENT_CONTRIBUTION",
          severity: "info",
          message: `"${line.rawLine}" looks like an investment contribution not matched to any recorded Investment.`,
          itemRawLine: line.rawLine,
        });
      }
    }

    // Missing-entry direction: an active loan whose EMI never appears anywhere in this
    // batch at all, but the batch's date range plausibly spans a full statement cycle
    // (>= 25 days between earliest and latest parsed line — a short/partial-month
    // import wouldn't be expected to contain every loan's EMI, so this check is
    // skipped rather than producing a false "missing" flag for a short statement).
    if (batchItems.length > 0) {
      const dates = batchItems.map((i) => i.parsedDate.getTime());
      const spanDays = (Math.max(...dates) - Math.min(...dates)) / (1000 * 60 * 60 * 24);
      if (spanDays >= 25) {
        for (const loan of loans) {
          const hasMatch = loanLines.some((line) => this.matchLoan([loan], { merchantNormalized: line.merchantNormalized, amount: line.parsedAmount, date: line.parsedDate }));
          if (!hasMatch) {
            findings.push({
              type: "MISSING_EXPECTED_EMI",
              severity: "info",
              message: `No statement line matched the recorded EMI for ${loan.lender} (₹${Number(loan.emiAmount).toFixed(2)}) in this batch's date range.`,
              loanId: loan.id,
            });
          }
        }
      }
    }

    return { findings, loansChecked: loans.length, investmentsChecked: investments.length };
  }

  // Generic short words that would otherwise cause false-positive word-level matches
  // (e.g. every "X Bank" lender sharing the word "bank") — stripped before comparing.
  private static readonly GENERIC_NAME_WORDS = new Set(["bank", "ltd", "limited", "the", "of", "india", "and", "co"]);

  private significantWords(name: string): string[] {
    return name
      .toLowerCase()
      .split(/\s+/)
      .filter((w) => w.length >= 3 && !ReconciliationService.GENERIC_NAME_WORDS.has(w));
  }

  private matchLoan(
    loans: { id: string; lender: string; emiAmount: unknown }[],
    line: { merchantNormalized: string; amount: number; date: Date },
  ) {
    const merchantLower = line.merchantNormalized.toLowerCase();
    // Word-level match on the lender name first (e.g. merchant "HDFC EMI Payment" vs
    // lender "HDFC Bank" matches on the significant word "hdfc", ignoring the generic
    // word "bank") — deliberately NOT a whole-string substring match, since a
    // statement line essentially never repeats a lender's full registered name
    // verbatim. If no lender's significant words appear in the merchant text at all,
    // fall back to "the single loan whose EMI amount is within tolerance" — common for
    // statement lines that just say "EMI" or "LOAN PAYMENT" with no bank name. This
    // amount-based fallback intentionally only fires within tolerance: an amount that
    // already looks wrong shouldn't get pinned to a loan by amount alone (that's what
    // the name-based path above is for) — it should instead surface as unmatched, the
    // more honest signal to give a human.
    const byName = loans.find((l) => this.significantWords(l.lender).some((w) => merchantLower.includes(w)));
    if (byName) return byName;

    const byAmount = loans.filter((l) => {
      const expected = Number(l.emiAmount);
      const diffFraction = expected === 0 ? 1 : Math.abs(expected - line.amount) / expected;
      return diffFraction <= RECONCILIATION_AMOUNT_TOLERANCE_FRACTION;
    });
    return byAmount.length === 1 ? byAmount[0] : undefined;
  }

  private matchInvestment(
    investments: { id: string; name: string; purchaseDate: Date }[],
    line: { merchantNormalized: string; amount: number; date: Date },
  ) {
    const merchantLower = line.merchantNormalized.toLowerCase();
    return investments.find(
      (inv) =>
        this.significantWords(inv.name).some((w) => merchantLower.includes(w)) &&
        daysBetween(inv.purchaseDate, line.date) <= RECONCILIATION_DATE_TOLERANCE_DAYS,
    );
  }

  // ---- "already paid?" checks ------------------------------------------------------------------------------------

  private static readonly SCHEDULE_NAME_GENERIC = new Set([
    ...ReconciliationService.GENERIC_NAME_WORDS, "fund", "sip", "direct", "growth", "plan", "regular", "mutual", "scheme",
    "insurance", "life", "general", "health", "company", "finance", "housing", "auto", "loan",
    // Fund-style words shared by many funds ("Axis Bluechip" must not match "Direct Equity - Blue-chip Basket").
    "equity", "basket", "blue", "chip", "bluechip", "large", "mid", "small", "cap", "index", "value", "tax", "saver", "hybrid",
    "debt", "liquid", "balanced", "opportunities", "advantage", "portfolio", "stocks", "shares",
  ]);

  private static compact(text: string): string {
    return text.toLowerCase().replace(/[^a-z0-9]/g, "");
  }

  /** True when a distinctive word of a fund / insurer / lender name appears in the statement narration, also when the
   * bank glued the words together ("axisbluechip"). */
  private nameMatches(name: string, merchantNormalized: string): boolean {
    const merchant = ReconciliationService.compact(merchantNormalized);
    return name
      .toLowerCase()
      .split(/[^a-z0-9]+/)
      .filter((w) => w.length >= 3 && !ReconciliationService.SCHEDULE_NAME_GENERIC.has(w))
      .some((w) => merchant.includes(w));
  }

  private static amountClose(expected: number, actual: number): boolean {
    return expected > 0 && Math.abs(expected - actual) / expected <= RECONCILIATION_AMOUNT_TOLERANCE_FRACTION;
  }

  private static fmtDate(d: Date): string {
    return d.toLocaleDateString("en-IN", { day: "numeric", month: "short", year: "numeric", timeZone: "Asia/Kolkata" });
  }

  private static rupees(n: number): string {
    return `₹${n.toLocaleString("en-IN", { maximumFractionDigits: 2 })}`;
  }

  private async checkAlreadyRecorded(
    userId: string,
    line: { merchantNormalized: string; amount: number; date: Date },
    base: LineClassification,
  ): Promise<LineClassification | null> {
    const db = this.prisma!.client;
    const windowDays = ALREADY_RECORDED_WINDOW_DAYS;
    const from = new Date(line.date.getTime() - windowDays * 86_400_000);
    const to = new Date(line.date.getTime() + windowDays * 86_400_000);

    // 1) SIP / investment contribution
    if (base.transactionKind === "INVESTMENT_CONTRIBUTION") {
      const schedules = await db.investment.findMany({
        where: { userId },
        select: { id: true, name: true, monthlyContribution: true, contributionDay: true, sipActive: true, sipMode: true, sipAutoFrom: true },
      });
      // Only investments that have a recurring schedule can be "this SIP".
      const sips = schedules.filter((i) => i.sipActive || i.monthlyContribution != null);
      const byName = sips.filter((i) => this.nameMatches(i.name, line.merchantNormalized));
      const byAmount = sips.filter((i) => i.monthlyContribution != null && ReconciliationService.amountClose(Number(i.monthlyContribution), line.amount));
      // Name + amount is the strongest; then a unique name; then a unique SIP of that amount.
      const both = byName.filter((i) => byAmount.includes(i));
      const inv =
        both.length === 1 ? both[0] : byName.length === 1 ? byName[0] : byAmount.filter((i) => i.sipActive).length === 1 ? byAmount.filter((i) => i.sipActive)[0] : base.matchedRecordId ? schedules.find((i) => i.id === base.matchedRecordId) : undefined;
      if (!inv) return null;

      const recorded = await db.investmentCashflow.findFirst({
        where: { userId, investmentId: inv.id, type: "CONTRIBUTION", occurredAt: { gte: from, lte: to } },
        orderBy: { occurredAt: "asc" },
      });
      if (recorded && ReconciliationService.amountClose(Number(recorded.amount), line.amount)) {
        const how = recorded.origin === "RECURRING" ? "recorded automatically by your SIP autopay (Auto mode)" : recorded.origin === "BANK_INGESTION" ? "imported from an earlier statement" : "already recorded";
        return {
          transactionKind: "INVESTMENT_CONTRIBUTION",
          matchedRecordId: inv.id,
          reconciliationNote: `${ALREADY_RECORDED_PREFIX} the ${ReconciliationService.rupees(Number(recorded.amount))} SIP to ${inv.name} on ${ReconciliationService.fmtDate(recorded.occurredAt)} was ${how}. Skip this line (Reject) so it is not counted twice.`,
        };
      }
      if (recorded) {
        return {
          transactionKind: "INVESTMENT_CONTRIBUTION",
          matchedRecordId: inv.id,
          reconciliationNote: `Your ${inv.name} SIP has ${ReconciliationService.rupees(Number(recorded.amount))} recorded on ${ReconciliationService.fmtDate(recorded.occurredAt)}, but the bank debited ${ReconciliationService.rupees(line.amount)}. Check the SIP amount under Investments (a step-up?) and skip this line here.`,
        };
      }
      if (inv.sipActive && inv.sipMode === "AUTO" && (!inv.sipAutoFrom || inv.sipAutoFrom <= to)) {
        return {
          transactionKind: "INVESTMENT_CONTRIBUTION",
          matchedRecordId: inv.id,
          reconciliationNote: `${ALREADY_RECORDED_PREFIX} ${inv.name} is on SIP autopay (Auto mode), so this instalment is recorded automatically on its due date${inv.contributionDay ? ` (day ${inv.contributionDay})` : ""}. Skip this line (Reject) so it is not counted twice.`,
        };
      }
      return {
        transactionKind: "INVESTMENT_CONTRIBUTION",
        matchedRecordId: inv.id,
        reconciliationNote: `This is your ${inv.name} SIP${inv.monthlyContribution ? ` (${ReconciliationService.rupees(Number(inv.monthlyContribution))}${inv.contributionDay ? ` on day ${inv.contributionDay}` : ""})` : ""}, not yet recorded for this month. Reject it here and mark the instalment paid under Investments (or switch the SIP to Auto), so it is counted once, as an investment.`,
      };
    }

    // 2) Loan EMI already marked paid for that month
    if (base.transactionKind === "LOAN_EMI" && base.matchedRecordId) {
      const period = `${line.date.getFullYear()}-${String(line.date.getMonth() + 1).padStart(2, "0")}`;
      const paid = await db.loanPayment.findFirst({ where: { userId, loanId: base.matchedRecordId, period } });
      if (paid) {
        return {
          ...base,
          reconciliationNote: `${ALREADY_RECORDED_PREFIX} the ${period} EMI (${ReconciliationService.rupees(Number(paid.amount))}) for this loan was marked paid on ${ReconciliationService.fmtDate(paid.paidAt)}. Skip this line (Reject) so it is not counted twice.`,
        };
      }
      return null;
    }

    // 3) Insurance premium already posted by the premium schedule (Auto mode or "Paid")
    if (base.transactionKind === "EXPENSE") {
      const looksLikeInsurance = INSURANCE_MERCHANT_KEYWORDS.test(line.merchantNormalized);
      const policies = await db.insurancePolicy.findMany({
        where: { userId },
        select: { id: true, provider: true, premiumAmount: true, premiumMode: true },
      });
      const candidates = policies.filter(
        (p) => (looksLikeInsurance || this.nameMatches(p.provider, line.merchantNormalized)) && ReconciliationService.amountClose(Number(p.premiumAmount), line.amount),
      );
      const named = candidates.filter((p) => this.nameMatches(p.provider, line.merchantNormalized));
      const pool = named.length ? named : candidates;
      if (pool.length === 0) return null;
      const event = await db.insurancePremiumEvent.findFirst({
        where: { userId, policyId: { in: pool.map((p) => p.id) }, status: { in: ["POSTED", "LINKED"] }, dueDate: { gte: from, lte: to } },
        orderBy: { dueDate: "asc" },
      });
      if (!event) return null;
      const policy = pool.find((p) => p.id === event.policyId)!;
      const how = policy.premiumMode === "AUTO" ? "posted automatically (Auto mode)" : "already recorded";
      return {
        transactionKind: "EXPENSE",
        matchedRecordId: policy.id,
        reconciliationNote: `${ALREADY_RECORDED_PREFIX} the ${policy.provider} premium due ${ReconciliationService.fmtDate(event.dueDate)}${event.amount ? ` (${ReconciliationService.rupees(Number(event.amount))})` : ""} was ${how}. Skip this line (Reject) so it is not counted twice.`,
      };
    }
    return null;
  }
}
