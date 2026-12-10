// Pure helpers for premium-period keys. The key is the idempotency component of
// Expense(sourceType = "INSURANCE_PREMIUM", sourceId = policyId, sourceReference = period),
// so the same policy + period can only ever have ONE linked expense — whether it was
// entered by hand or generated.

export const INSURANCE_PREMIUM_SOURCE = "INSURANCE_PREMIUM";
export const INSURANCE_PREMIUM_CATEGORY = "Insurance Premium";

export type PremiumFrequency = "ONE_TIME" | "WEEKLY" | "MONTHLY" | "QUARTERLY" | "YEARLY";

const pad = (n: number) => String(n).padStart(2, "0");

/** ISO-8601 week number (Mon-start) and its week-year. */
function isoWeek(d: Date): { year: number; week: number } {
  const t = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()));
  const dow = t.getUTCDay() || 7;
  t.setUTCDate(t.getUTCDate() + 4 - dow);
  const yearStart = Date.UTC(t.getUTCFullYear(), 0, 1);
  return { year: t.getUTCFullYear(), week: Math.ceil(((t.getTime() - yearStart) / 86_400_000 + 1) / 7) };
}

/**
 * The premium period a date falls in, per the policy's frequency:
 *   MONTHLY "2026-09", QUARTERLY "2026-Q3", YEARLY "2026", WEEKLY "2026-W37",
 *   ONE_TIME "ONE_TIME" (a single-premium policy has exactly one premium).
 */
export function premiumPeriodKey(frequency: PremiumFrequency, date: Date): string {
  const y = date.getUTCFullYear();
  const m = date.getUTCMonth() + 1;
  switch (frequency) {
    case "MONTHLY":
      return `${y}-${pad(m)}`;
    case "QUARTERLY":
      return `${y}-Q${Math.floor((m - 1) / 3) + 1}`;
    case "YEARLY":
      return `${y}`;
    case "WEEKLY": {
      const w = isoWeek(date);
      return `${w.year}-W${pad(w.week)}`;
    }
    case "ONE_TIME":
      return "ONE_TIME";
  }
}

const PERIOD_PATTERNS: Record<PremiumFrequency, RegExp> = {
  MONTHLY: /^\d{4}-(0[1-9]|1[0-2])$/,
  QUARTERLY: /^\d{4}-Q[1-4]$/,
  YEARLY: /^\d{4}$/,
  WEEKLY: /^\d{4}-W(0[1-9]|[1-4]\d|5[0-3])$/,
  ONE_TIME: /^ONE_TIME$/,
};

/** True when an explicitly supplied period string is valid for the policy's frequency. */
export const isValidPremiumPeriod = (frequency: PremiumFrequency, period: string): boolean =>
  PERIOD_PATTERNS[frequency].test(period);

// --- Premium schedule (Protect) -------------------------------------------------------------------

export interface PremiumScheduleSpec {
  frequency: PremiumFrequency;
  startDate: Date; // first premium due date
  dueDay?: number | null; // day of month for monthly / quarterly / yearly (defaults to startDate's day)
  endDate?: Date | null; // last premium date (premium-paying term)
}

const MONTH_STEP: Partial<Record<PremiumFrequency, number>> = { MONTHLY: 1, QUARTERLY: 3, YEARLY: 12 };
const utcDay = (d: Date) => new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()));

/** The k-th due date of a schedule (k = 0 is the first premium). Day-of-month is clamped. */
export function premiumDueDateAt(spec: PremiumScheduleSpec, k: number): Date {
  const start = utcDay(spec.startDate);
  if (spec.frequency === "WEEKLY") return new Date(start.getTime() + k * 7 * 86_400_000);
  if (spec.frequency === "ONE_TIME") return start;
  const step = MONTH_STEP[spec.frequency] ?? 12;
  const monthIndex = start.getUTCMonth() + k * step;
  const year = start.getUTCFullYear() + Math.floor(monthIndex / 12);
  const month = ((monthIndex % 12) + 12) % 12;
  const lastDay = new Date(Date.UTC(year, month + 1, 0)).getUTCDate();
  const day = Math.min(Math.max(1, spec.dueDay ?? start.getUTCDate()), lastDay);
  return new Date(Date.UTC(year, month, day));
}

/**
 * Every due date of the schedule within [from, to] (inclusive, by calendar day), oldest first,
 * never after endDate. Bounded so a bad start date can never loop for long.
 */
export function premiumDueDates(spec: PremiumScheduleSpec, from: Date, to: Date, max = 600): Date[] {
  const lo = utcDay(from).getTime();
  const hi = utcDay(to).getTime();
  const end = spec.endDate ? utcDay(spec.endDate).getTime() : Number.POSITIVE_INFINITY;
  const out: Date[] = [];
  // `max` caps how many dates are RETURNED; the walk itself is bounded separately (≈ 100 years of
  // weekly premiums), so a policy that started long ago still reaches today's window.
  const steps = spec.frequency === "ONE_TIME" ? 1 : 5200;
  for (let k = 0; k < steps && out.length < max; k++) {
    const d = premiumDueDateAt(spec, k);
    const t = d.getTime();
    if (t > hi || t > end) break;
    if (t >= lo) out.push(d);
  }
  return out;
}

/** The next due date on/after `from`, or null when the schedule has ended. */
export function nextPremiumDueDate(spec: PremiumScheduleSpec, from: Date): Date | null {
  const lo = utcDay(from).getTime();
  const end = spec.endDate ? utcDay(spec.endDate).getTime() : Number.POSITIVE_INFINITY;
  const count = spec.frequency === "ONE_TIME" ? 1 : 2000;
  for (let k = 0; k < count; k++) {
    const d = premiumDueDateAt(spec, k);
    if (d.getTime() > end) return null;
    if (d.getTime() >= lo) return d;
  }
  return null;
}

export const isSchedulableFrequency = (f: string): f is PremiumFrequency =>
  f === "MONTHLY" || f === "QUARTERLY" || f === "YEARLY" || f === "WEEKLY" || f === "ONE_TIME";
