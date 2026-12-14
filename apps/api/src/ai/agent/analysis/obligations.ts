// Plain loan / premium arithmetic for the agent's answers ("when will my car loan finish?", "upcoming premiums",
// "prepay or invest?"). Reads the user's own loan and policy fields; stores nothing and changes no record.

const MONTHS_BY_FREQUENCY: Record<string, number> = { WEEKLY: 0.25, BIWEEKLY: 0.5, MONTHLY: 1, QUARTERLY: 3, YEARLY: 12 };

/** Months left on a reducing-balance loan at this EMI (rounded up), and the interest still to be paid. Null when the
 * EMI does not even cover the monthly interest (the loan never ends at this EMI). */
export function loanRemaining(outstanding: number, annualRatePct: number, emi: number): { months: number; interest: number } | null {
  if (outstanding <= 0) return { months: 0, interest: 0 };
  if (emi <= 0) return null;
  const r = annualRatePct / 1200;
  if (r === 0) {
    const months = Math.ceil(outstanding / emi);
    return { months, interest: 0 };
  }
  if (emi <= outstanding * r) return null;
  const exact = -Math.log(1 - (r * outstanding) / emi) / Math.log(1 + r);
  const months = Math.ceil(exact - 1e-9);
  // Interest = everything paid minus the principal; the last EMI is partial, so use the exact (fractional) count.
  const interest = Math.max(0, emi * exact - outstanding);
  return { months, interest };
}

export function addMonths(d: Date, n: number): Date {
  const out = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + n, 1));
  const lastDay = new Date(Date.UTC(out.getUTCFullYear(), out.getUTCMonth() + 1, 0)).getUTCDate();
  out.setUTCDate(Math.min(d.getUTCDate(), lastDay));
  return out;
}

/** The next premium due on or after `now`, from an anchor date (first premium or renewal date) and the frequency. */
export function nextDueDate(anchor: Date, frequency: string, now: Date): Date | null {
  const step = MONTHS_BY_FREQUENCY[frequency];
  if (frequency === "ONE_TIME" || !step) return anchor >= startOfDay(now) ? anchor : null;
  const today = startOfDay(now);
  if (step < 1) {
    const days = step === 0.25 ? 7 : 14;
    let d = new Date(anchor);
    while (d < today) d = new Date(d.getTime() + days * 86_400_000);
    while (d.getTime() - days * 86_400_000 >= today.getTime()) d = new Date(d.getTime() - days * 86_400_000);
    return d;
  }
  let k = 0;
  let d = anchor;
  while (d < today && k < 1200) d = addMonths(anchor, ++k * step);
  while (k > -1200) {
    const prev = addMonths(anchor, (k - 1) * step);
    if (prev < today) break;
    k -= 1;
    d = prev;
  }
  return d;
}

const startOfDay = (d: Date) => new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()));

export interface PrepayVsInvest {
  monthsBefore: number;
  monthsAfter: number;
  interestSaved: number;
  /** What the same lump sum could grow to by the original payoff date at the assumed return (an estimate, not a promise). */
  investedValue: number;
  investedGain: number;
  /** The freed EMIs after an early payoff, invested at the same rate until the original payoff date. */
  freedEmiValue: number;
  prepayTotal: number;
  investTotal: number;
}

export function prepayVsInvest(outstanding: number, annualRatePct: number, emi: number, lump: number, expectedReturnPct: number): PrepayVsInvest | null {
  const before = loanRemaining(outstanding, annualRatePct, emi);
  const after = loanRemaining(Math.max(0, outstanding - lump), annualRatePct, emi);
  if (!before || !after) return null;
  const m = expectedReturnPct / 1200;
  const investedValue = lump * Math.pow(1 + m, before.months);
  const freedMonths = before.months - after.months;
  // EMIs no longer paid after the early payoff, invested monthly until the original end date.
  const freedEmiValue = freedMonths > 0 && m > 0 ? emi * ((Math.pow(1 + m, freedMonths) - 1) / m) : emi * freedMonths;
  return {
    monthsBefore: before.months,
    monthsAfter: after.months,
    interestSaved: Math.max(0, before.interest - after.interest),
    investedValue,
    investedGain: investedValue - lump,
    freedEmiValue,
    prepayTotal: freedEmiValue,
    investTotal: investedValue,
  };
}
