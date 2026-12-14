// Long-range net-worth projection ("predict my wealth after 20 years with a normal salary hike"). A transparent
// month-by-month model of the user's own numbers. It is an ESTIMATE with every assumption stated; it reads only, stores
// nothing, and does not replace any calculation used elsewhere in the app.

export interface ProjectionLoan { outstanding: number; ratePct: number; emi: number }

export interface ProjectionInput {
  monthlyIncome: number;
  monthlyExpenses: number; // as the app's affordability check uses it: spending excluding EMIs counted separately
  investments: number;
  cash: number; // available + emergency cash
  otherAssets: number; // property and other assets
  loans: ProjectionLoan[];
  years: number;
  salaryGrowthPct: number; // yearly increment
  inflationPct: number; // yearly growth of spending
  returnPct: number; // investments
  cashReturnPct: number; // savings account / FD
  assetGrowthPct: number; // property
}

export interface ProjectionPoint { year: number; netWorth: number; investments: number; cash: number; otherAssets: number; debt: number; monthlyIncome: number; monthlyExpenses: number; realNetWorth: number }

export function projectWealth(i: ProjectionInput): ProjectionPoint[] {
  let income = i.monthlyIncome;
  let expenses = i.monthlyExpenses;
  let inv = i.investments;
  let cash = i.cash;
  let other = i.otherAssets;
  const loans = i.loans.map((l) => ({ ...l, bal: l.outstanding }));
  const mr = (p: number) => Math.pow(1 + p / 100, 1 / 12) - 1;
  const rInv = mr(i.returnPct), rCash = mr(i.cashReturnPct), rAsset = mr(i.assetGrowthPct);
  const out: ProjectionPoint[] = [];
  const point = (year: number): ProjectionPoint => {
    const debt = loans.reduce((t, l) => t + l.bal, 0);
    const nw = inv + cash + other - debt;
    return { year, netWorth: nw, investments: inv, cash, otherAssets: other, debt, monthlyIncome: income, monthlyExpenses: expenses, realNetWorth: nw / Math.pow(1 + i.inflationPct / 100, year) };
  };
  out.push(point(0));
  for (let m = 1; m <= i.years * 12; m++) {
    let emis = 0;
    for (const l of loans) {
      if (l.bal <= 0) continue;
      const interest = l.bal * (l.ratePct / 1200);
      const pay = Math.min(l.emi, l.bal + interest);
      l.bal = Math.max(0, l.bal + interest - pay);
      emis += pay;
    }
    const surplus = income - expenses - emis;
    inv = inv * (1 + rInv);
    cash = cash * (1 + rCash);
    other = other * (1 + rAsset);
    if (surplus >= 0) inv += surplus;
    else {
      const need = -surplus;
      const fromCash = Math.min(cash, need);
      cash -= fromCash;
      inv -= need - fromCash;
    }
    if (m % 12 === 0) {
      income *= 1 + i.salaryGrowthPct / 100;
      expenses *= 1 + i.inflationPct / 100;
      out.push(point(m / 12));
    }
  }
  return out;
}

/** Salary growth the user asked for: an explicit "10%" wins; "industry norm / average / typical / standard" or nothing
 * uses the default. */
export function salaryGrowthFromText(text: string): number | null {
  const m = text.match(/(\d{1,2}(?:\.\d)?)\s*%\s*(?:a |per |each |every |yearly |annual |p\.?a\.?|hike|increment|raise|increase|growth)?/i);
  if (m && /hike|increment|raise|increase|growth|salary|income/i.test(text)) return Number(m[1]);
  return null;
}

export function horizonFromText(text: string): number | null {
  const m = text.match(/\b(\d{1,2})\s*(?:years?|yrs?|saal)\b/i);
  if (m) {
    const n = Number(m[1]);
    return n >= 1 && n <= 40 ? n : null;
  }
  return null;
}
