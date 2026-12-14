// Affordability and purchase-planning maths for the AI agent. Pure, deterministic, no I/O: every figure the agent shows
// for "can I buy a car?", "how much house can I afford?" or "plan a 50 lakh house by 2056" is computed here from the
// user's own recorded numbers plus the published assumptions below, and every assumption is shown with the answer.
// Nothing here writes data; the agent only PROPOSES a goal, which the user approves or rejects.

export interface MoneyProfile {
  /** Monthly take-home income (this month, or the recent average when this month has none yet). */
  monthlyIncome: number | null;
  incomeBasis: string;
  /** Typical monthly spending (average of recent complete months when available). */
  monthlyExpenses: number | null;
  expensesBasis: string;
  /** EMIs already being paid on existing loans. */
  existingEmi: number;
  /** Active SIP schedules, converted to a monthly amount. */
  committedSip: number;
  /** Monthly contributions planned for goals. */
  goalContributions: number;
  emergencyBalance: number;
  /** Average essential spending per month (the emergency-fund yardstick); falls back to total spending. */
  essentialMonthly: number | null;
  /** Spendable cash outside the emergency fund. */
  liquidCash: number;
}

/** Every assumption used, so the answer can show it and the user can challenge it. */
export const ASSUMPTIONS = {
  carLoanRatePct: 9.5,
  carTenureMonths: 48,
  carEmiShareComfortable: 0.1,
  carEmiShareStretch: 0.15,
  carOnRoadExtraShare: 0.1, // registration, insurance and other on-road charges over the ex-showroom price
  homeLoanRatePct: 8.5,
  homeTenureMonths: 240,
  homeEmiShareComfortable: 0.3,
  homeEmiShareMax: 0.4, // typical bank limit on total EMIs as a share of take-home income (FOIR)
  homeExtraCostShare: 0.07, // stamp duty, registration and other one-time costs
  downPaymentShare: 0.2,
  emergencyMonths: 6,
  stepUpPct: 10,
  // Price caps as a multiple of ANNUAL take-home income: a car loses value, so it is capped tightly; a house is capped
  // at the multiple lenders and planners commonly use.
  carPriceToIncomeComfortable: 0.35,
  carPriceToIncomeStretch: 0.5,
  housePriceToIncomeComfortable: 4,
  housePriceToIncomeMax: 5,
} as const;

const round = (n: number, to = 1): number => Math.round(n / to) * to;
export const roundRupees = (n: number): number => Math.round(n);
/** Presented amounts are rounded so they read as estimates, not false precision. */
export const roundEstimate = (n: number): number => (Math.abs(n) >= 100_000 ? round(n, 1_000) : round(n, 100));

/** Standard reducing-balance EMI. */
export function emiFor(principal: number, annualRatePct: number, months: number): number {
  if (principal <= 0 || months <= 0) return 0;
  const r = annualRatePct / 12 / 100;
  if (r === 0) return principal / months;
  const f = Math.pow(1 + r, months);
  return (principal * r * f) / (f - 1);
}

/** Largest loan a given EMI can service (present value of the EMI stream). */
export function loanForEmi(emi: number, annualRatePct: number, months: number): number {
  if (emi <= 0 || months <= 0) return 0;
  const r = annualRatePct / 12 / 100;
  if (r === 0) return emi * months;
  return (emi * (1 - Math.pow(1 + r, -months))) / r;
}

/** Monthly SIP (paid at the start of each month) needed to reach `target` in `months` at `annualReturnPct`. */
export function requiredSip(target: number, annualReturnPct: number, months: number): number {
  if (target <= 0) return 0;
  if (months <= 0) return target;
  const m = annualReturnPct / 12 / 100;
  if (m === 0) return target / months;
  return target / (((Math.pow(1 + m, months) - 1) / m) * (1 + m));
}

/** Future value of a monthly SIP that grows by `stepUpPct` every 12 months. Linear in the starting amount. */
export function stepUpFutureValue(startMonthly: number, annualReturnPct: number, months: number, stepUpPct: number): number {
  const m = annualReturnPct / 12 / 100;
  let fv = 0;
  let sip = startMonthly;
  for (let i = 0; i < months; i++) {
    if (i > 0 && i % 12 === 0) sip *= 1 + stepUpPct / 100;
    fv = (fv + sip) * (1 + m);
  }
  return fv;
}

/** Starting SIP for a yearly step-up plan that reaches `target`. */
export function requiredStepUpSip(target: number, annualReturnPct: number, months: number, stepUpPct: number): number {
  if (target <= 0) return 0;
  const unit = stepUpFutureValue(1, annualReturnPct, months, stepUpPct);
  return unit > 0 ? target / unit : target;
}

export const futureCost = (todayCost: number, inflationPct: number, years: number): number => todayCost * Math.pow(1 + inflationPct / 100, years);

/** SIP amount per period -> monthly equivalent. */
export function monthlyEquivalent(amount: number, frequency: string): number {
  switch (frequency) {
    case "WEEKLY": return (amount * 52) / 12;
    case "BIWEEKLY": return (amount * 26) / 12;
    case "QUARTERLY": return amount / 3;
    case "YEARLY": return amount / 12;
    default: return amount;
  }
}

/** Conservative expected return by horizon (equity-heavy for long goals, debt-heavy for short ones). */
export function defaultReturnPct(years: number): number {
  if (years >= 7) return 10;
  if (years >= 3) return 8;
  return 6.5;
}

export type Asset = "car" | "house" | "bike" | "other";
export function defaultInflationPct(asset: Asset): number {
  return asset === "house" ? 6 : asset === "car" || asset === "bike" ? 5 : 6;
}

export interface Headroom {
  surplus: number | null; // income - spending - existing EMIs
  freeAfterCommitments: number | null; // surplus - SIPs - goal contributions
  emergencyTarget: number | null;
  emergencyGap: number;
  cashForPurchase: number; // liquid cash minus any emergency-fund shortfall and a one-month buffer
}

export function headroom(p: MoneyProfile): Headroom {
  const spend = p.monthlyExpenses ?? 0;
  const surplus = p.monthlyIncome === null ? null : p.monthlyIncome - spend - p.existingEmi;
  const free = surplus === null ? null : surplus - p.committedSip - p.goalContributions;
  const yardstick = p.essentialMonthly ?? p.monthlyExpenses;
  const emergencyTarget = yardstick === null ? null : yardstick * ASSUMPTIONS.emergencyMonths;
  const emergencyGap = emergencyTarget === null ? 0 : Math.max(0, emergencyTarget - p.emergencyBalance);
  const buffer = p.monthlyExpenses ?? 0;
  return { surplus, freeAfterCommitments: free, emergencyTarget, emergencyGap, cashForPurchase: Math.max(0, p.liquidCash - emergencyGap - buffer) };
}

export interface AffordTier {
  label: string;
  emi: number;
  loan: number;
  downPayment: number;
  /** All-in price (on-road for a car, including one-time costs for a house). */
  maxPrice: number;
  /** What it means on the price tag (ex-showroom / property price). */
  listPrice: number;
  limitedBy: string;
}

export interface AffordabilityResult {
  asset: Asset;
  ok: boolean;
  reason?: string;
  headroom: Headroom;
  tiers: AffordTier[];
  cashOnlyPrice: number;
  checks: { label: string; ok: boolean; detail: string }[];
  /** When a price was named: can it be done comfortably / with a stretch / not yet. */
  verdictForPrice?: { price: number; verdict: "comfortable" | "stretch" | "not_yet"; monthsToSaveDown: number | null; emiAtPrice: number };
}

function tier(label: string, emiCap: number, limitedBy: string, cash: number, ratePct: number, months: number, extraShare: number, priceCap: { value: number; label: string }): AffordTier {
  const emi = Math.max(0, emiCap);
  const loan = loanForEmi(emi, ratePct, months);
  // The down payment must be at least 20% of the list price, and one-time extras are paid in cash on top:
  //   price*(1+extra) <= loan + cash   and   price*(downShare + extra) <= cash   and   price <= income-based cap
  const candidates: [number, string][] = [
    [(loan + cash) / (1 + extraShare), limitedBy],
    [cash / (ASSUMPTIONS.downPaymentShare + extraShare), "your cash available for the down payment"],
    [priceCap.value, priceCap.label],
  ];
  const [raw, by] = candidates.reduce((a, b) => (b[0] < a[0] ? b : a));
  const listPrice = Math.max(0, raw);
  const maxPrice = listPrice * (1 + extraShare);
  const usedLoan = Math.max(0, Math.min(loan, listPrice * (1 - ASSUMPTIONS.downPaymentShare)));
  return { label, emi: emiFor(usedLoan, ratePct, months), loan: usedLoan, downPayment: Math.max(0, maxPrice - usedLoan), maxPrice, listPrice, limitedBy: by };
}

export function affordability(p: MoneyProfile, asset: Asset, price?: number | null): AffordabilityResult {
  const h = headroom(p);
  const checks: AffordabilityResult["checks"] = [];
  if (p.monthlyIncome === null || p.monthlyIncome <= 0) {
    return { asset, ok: false, reason: "I need your income to work this out. Add this month's salary (or recent income) and ask again.", headroom: h, tiers: [], cashOnlyPrice: 0, checks };
  }
  const income = p.monthlyIncome;
  const isHouse = asset === "house";
  const rate = isHouse ? ASSUMPTIONS.homeLoanRatePct : ASSUMPTIONS.carLoanRatePct;
  const months = isHouse ? ASSUMPTIONS.homeTenureMonths : ASSUMPTIONS.carTenureMonths;
  const extra = isHouse ? ASSUMPTIONS.homeExtraCostShare : ASSUMPTIONS.carOnRoadExtraShare;
  const foirRoom = ASSUMPTIONS.homeEmiShareMax * income - p.existingEmi;
  const surplusRoom = Math.max(0, (h.surplus ?? 0) - p.committedSip);

  checks.push({ label: "Monthly surplus after spending and EMIs", ok: (h.surplus ?? 0) > 0, detail: h.surplus === null ? "unknown" : `${Math.round(h.surplus)}` });
  checks.push({ label: "Emergency fund", ok: h.emergencyGap === 0, detail: h.emergencyGap === 0 ? "fully funded" : `short by ${Math.round(h.emergencyGap)}` });
  checks.push({ label: "Existing EMIs within 40% of income", ok: foirRoom > 0, detail: `${Math.round((p.existingEmi / income) * 1000) / 10}% used` });

  const annual = income * 12;
  const pick = (share: number, label: string, priceMultiple: number): AffordTier => {
    const caps: [number, string][] = [
      [share * income, `the ${Math.round(share * 100)}% of income rule for ${isHouse ? "home" : "vehicle"} EMIs`],
      [foirRoom, "the 40% cap on all EMIs together"],
      [surplusRoom, "your monthly surplus after SIPs"],
    ];
    const [cap, by] = caps.reduce((a, b) => (b[0] < a[0] ? b : a));
    const capLabel = isHouse ? `the ${priceMultiple}× annual income guideline for a home` : `the ${Math.round(priceMultiple * 100)}% of annual income guideline for a ${asset === "bike" ? "two-wheeler" : "car"}`;
    return tier(label, cap, by, h.cashForPurchase, rate, months, extra, { value: priceMultiple * annual, label: capLabel });
  };
  const tiers = isHouse
    ? [pick(ASSUMPTIONS.homeEmiShareComfortable, "Comfortable", ASSUMPTIONS.housePriceToIncomeComfortable), pick(ASSUMPTIONS.homeEmiShareMax, "Maximum", ASSUMPTIONS.housePriceToIncomeMax)]
    : [pick(ASSUMPTIONS.carEmiShareComfortable, "Comfortable", ASSUMPTIONS.carPriceToIncomeComfortable), pick(ASSUMPTIONS.carEmiShareStretch, "Stretch", ASSUMPTIONS.carPriceToIncomeStretch)];
  const cashOnlyPrice = h.cashForPurchase / (1 + extra);

  let verdictForPrice: AffordabilityResult["verdictForPrice"];
  if (price && price > 0) {
    const verdict = price <= tiers[0].listPrice ? "comfortable" : price <= tiers[1].listPrice ? "stretch" : "not_yet";
    const downNeeded = price * (ASSUMPTIONS.downPaymentShare + extra);
    const shortfall = Math.max(0, downNeeded - h.cashForPurchase);
    const saving = Math.max(0, h.freeAfterCommitments ?? 0);
    const monthsToSaveDown = shortfall === 0 ? 0 : saving > 0 ? Math.ceil(shortfall / saving) : null;
    verdictForPrice = { price, verdict, monthsToSaveDown, emiAtPrice: emiFor(price * (1 - ASSUMPTIONS.downPaymentShare), rate, months) };
  }
  const ok = tiers[0].listPrice > 0 || cashOnlyPrice > 0;
  return { asset, ok, ...(ok ? {} : { reason: "Right now there is no room for a new EMI or a down payment without touching your emergency fund." }), headroom: h, tiers, cashOnlyPrice, checks, ...(verdictForPrice ? { verdictForPrice } : {}) };
}

export interface PurchasePlan {
  asset: Asset;
  todayCost: number;
  years: number;
  months: number;
  inflationPct: number;
  returnPct: number;
  futureCost: number;
  /** Buying outright: full future cost plus one-time extras. */
  fullTarget: number;
  fullSip: number;
  fullStepUpSip: number;
  /** Down payment + one-time extras, the rest on a loan. */
  downTarget: number;
  downSip: number;
  downStepUpSip: number;
  loanAtPurchase: number;
  emiAtPurchase: number;
  /** What a flat "cost / months" plan would say, for contrast. */
  naiveMonthly: number;
}

export function planPurchase(input: { asset: Asset; todayCost: number; years: number; inflationPct?: number; returnPct?: number; existingCorpus?: number }): PurchasePlan {
  const years = Math.max(0.25, input.years);
  const months = Math.max(1, Math.round(years * 12));
  const inflationPct = input.inflationPct ?? defaultInflationPct(input.asset);
  const returnPct = input.returnPct ?? defaultReturnPct(years);
  const isHouse = input.asset === "house";
  const extra = isHouse ? ASSUMPTIONS.homeExtraCostShare : ASSUMPTIONS.carOnRoadExtraShare;
  const fc = futureCost(input.todayCost, inflationPct, years);
  const corpusFv = (input.existingCorpus ?? 0) * Math.pow(1 + returnPct / 100, years);
  const fullTarget = Math.max(0, fc * (1 + extra) - corpusFv);
  const downTarget = Math.max(0, fc * (ASSUMPTIONS.downPaymentShare + extra) - corpusFv);
  const loanAtPurchase = fc * (1 - ASSUMPTIONS.downPaymentShare);
  const rate = isHouse ? ASSUMPTIONS.homeLoanRatePct : ASSUMPTIONS.carLoanRatePct;
  const tenure = isHouse ? ASSUMPTIONS.homeTenureMonths : ASSUMPTIONS.carTenureMonths;
  return {
    asset: input.asset,
    todayCost: input.todayCost,
    years,
    months,
    inflationPct,
    returnPct,
    futureCost: fc,
    fullTarget,
    fullSip: requiredSip(fullTarget, returnPct, months),
    fullStepUpSip: requiredStepUpSip(fullTarget, returnPct, months, ASSUMPTIONS.stepUpPct),
    downTarget,
    downSip: requiredSip(downTarget, returnPct, months),
    downStepUpSip: requiredStepUpSip(downTarget, returnPct, months, ASSUMPTIONS.stepUpPct),
    loanAtPurchase,
    emiAtPurchase: emiFor(loanAtPurchase, rate, tenure),
    naiveMonthly: input.todayCost / months,
  };
}

// --- reading the request ---------------------------------------------------------------------------------------------

export function assetFromText(text: string): Asset | null {
  if (/\b(house|home|flat|apartment|villa|property|plot|land)\b/i.test(text)) return "house";
  if (/\b(car|suv|sedan|hatchback|vehicle)\b/i.test(text)) return "car";
  if (/\b(bike|scooter|motorcycle|two[- ]wheeler)\b/i.test(text)) return "bike";
  return null;
}

/** A target year ("by 2056", "in 2030") or horizon ("in 5 years") -> years from `now`. */
export function yearsFromText(text: string, now: Date = new Date()): number | null {
  const y = text.match(/\b(?:by|in|before|till|until|around|year)\s+(20\d{2}|21\d{2})\b/i) ?? text.match(/\b(20[2-9]\d|21\d{2})\b/);
  if (y) {
    const target = Number(y[1]);
    const years = target - now.getUTCFullYear() + (11 - now.getUTCMonth()) / 12;
    return years > 0 && years <= 60 ? Math.round(years * 10) / 10 : null;
  }
  const h = text.match(/\b(?:in|within|after|over|next)\s+(\d{1,2})\s*(?:years?|yrs?)\b/i);
  if (h) {
    const n = Number(h[1]);
    return n > 0 && n <= 60 ? n : null;
  }
  const mo = text.match(/\b(?:in|within|after|next)\s+(\d{1,3})\s*months?\b/i);
  if (mo) {
    const n = Number(mo[1]) / 12;
    return n > 0 && n <= 60 ? Math.round(n * 10) / 10 : null;
  }
  return null;
}

/** Target date (31 Dec of the target year, or today + horizon) as YYYY-MM-DD. */
export function targetDateFrom(years: number, now: Date = new Date()): string {
  const d = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
  d.setUTCMonth(d.getUTCMonth() + Math.round(years * 12));
  return d.toISOString().slice(0, 10);
}

/** Amount in rupees written as "₹50,00,000", "50 lakh", "50L", "1.2 cr", "8,00,000". Ignores 4-digit years. */
export function priceFromText(text: string): number | null {
  const unitRe = /(?:₹|rs\.?|inr)?\s*(\d+(?:[.,]\d+)*)\s*(lakhs?|lacs?|lac|l|cr|crores?|k|thousand)\b/i;
  const u = text.match(unitRe);
  if (u) {
    const n = Number(u[1].replace(/,/g, ""));
    const unit = u[2].toLowerCase();
    const mult = unit.startsWith("cr") ? 1e7 : unit === "k" || unit === "thousand" ? 1e3 : 1e5;
    return Number.isFinite(n) && n > 0 ? n * mult : null;
  }
  const plain = text.match(/(?:₹|rs\.?|inr)\s*(\d[\d,]{3,})/i) ?? text.match(/\b(\d{1,3}(?:,\d{2,3}){1,4})\b/);
  if (plain) {
    const n = Number(plain[1].replace(/,/g, ""));
    return Number.isFinite(n) && n >= 1000 ? n : null;
  }
  return null;
}
