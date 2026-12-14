import { SpendingTx } from "./spending-intelligence";
import { formatMoney } from "./financial-verification";
import { normalizeMerchantText } from "../../copilot-ingestion/merchant/merchant-normalization";

// Answers "how much did I spend on food this month", "top 3 categories in the last 3 months", "how much on Swiggy
// last month" straight from the user's expense rows. Plain arithmetic, no model: every figure is a sum of the rows.
// Investments, SIPs and emergency-fund transfers are never in these rows (the caller excludes SAVINGS categories).

export interface SpendPeriod {
  label: string; // "this month", "last month", "the last 3 months"
  from: Date; // inclusive
  to: Date; // exclusive
  prevFrom: Date; // the same-length period just before, for comparison
  prevTo: Date;
  prevLabel: string;
}

const MONTHS = ["january", "february", "march", "april", "may", "june", "july", "august", "september", "october", "november", "december"];
const monthStart = (y: number, m: number) => new Date(Date.UTC(y, m, 1));
const monthName = (d: Date) => d.toLocaleDateString("en-IN", { month: "long", year: "numeric", timeZone: "UTC" });

export function periodFromText(text: string, now: Date = new Date()): SpendPeriod {
  const q = text.toLowerCase();
  const y = now.getUTCFullYear();
  const m = now.getUTCMonth();
  const nMonths = q.match(/\b(?:last|past|previous)\s+(\d{1,2}|two|three|four|five|six)\s+(?:mon\w{0,4}|mnths?)\b/);
  if (nMonths) {
    const words: Record<string, number> = { two: 2, three: 3, four: 4, five: 5, six: 6 };
    const n = Math.min(6, Math.max(1, words[nMonths[1]] ?? Number(nMonths[1])));
    // The last N months = this month and the N-1 complete months before it.
    const from = monthStart(y, m - (n - 1));
    const to = monthStart(y, m + 1);
    return { label: `the last ${n} months`, from, to, prevFrom: monthStart(y, m - (2 * n - 1)), prevTo: from, prevLabel: `the ${n} months before` };
  }
  if (/\b(last|previous|pichle|pichhle|prev)\s+(?:mon\w{0,3}|mnth|mahine|mahina)\b/.test(q)) {
    const from = monthStart(y, m - 1);
    return { label: `last month (${monthName(from)})`, from, to: monthStart(y, m), prevFrom: monthStart(y, m - 2), prevTo: from, prevLabel: "the month before" };
  }
  const named = MONTHS.findIndex((name) => new RegExp(`\\b(?:in|for|during)\\s+${name}\\b|\\b${name}\\s+(?:20\\d{2})\\b`).test(q));
  if (named >= 0) {
    const yr = named > m ? y - 1 : y;
    const from = monthStart(yr, named);
    return { label: monthName(from), from, to: monthStart(yr, named + 1), prevFrom: monthStart(yr, named - 1), prevTo: from, prevLabel: "the month before" };
  }
  const from = monthStart(y, m);
  return { label: `this month (${monthName(from)})`, from, to: monthStart(y, m + 1), prevFrom: monthStart(y, m - 1), prevTo: from, prevLabel: "last month" };
}

// Everyday words → hints matched against the user's OWN category names (never invents a category).
const TOPIC_HINTS: { pattern: RegExp; hints: string[] }[] = [
  { pattern: /\b(food|eating out|eat out|dining|restaurants?|swiggy|zomato|khana)\b/, hints: ["food", "dining", "restaurant", "eating"] },
  { pattern: /\b(grocer(?:y|ies)|kirana|vegetables?|sabzi)\b/, hints: ["grocer"] },
  { pattern: /\b(transport|travel|commute|fuel|petrol|diesel|cab|uber|ola|metro)\b/, hints: ["transport", "travel", "fuel", "commute"] },
  { pattern: /\b(shopping|clothes|amazon|flipkart|myntra)\b/, hints: ["shopping"] },
  { pattern: /\b(entertainment|movies?|netflix|ott|streaming|subscriptions?)\b/, hints: ["entertainment", "subscription", "streaming"] },
  { pattern: /\b(utilit(?:y|ies)|electricity|bills?|internet|broadband|mobile recharge|phone bill|water)\b/, hints: ["utilit", "bill"] },
  { pattern: /\b(rent|housing)\b/, hints: ["rent", "housing"] },
  { pattern: /\b(health|medical|medicine|doctor|hospital|pharmacy)\b/, hints: ["health", "medical", "pharmacy"] },
  { pattern: /\b(education|school|fees|tuition|course)\b/, hints: ["education", "school", "tuition"] },
  { pattern: /\b(kids?|child(?:ren)?|children's|son|daughter|baby|daycare|creche)\b/, hints: ["child", "kid", "education", "school", "daycare"] },
  { pattern: /\b(emis?|loan repayments?)\b/, hints: ["emi", "loan"] },
  { pattern: /\b(insurance|premiums?)\b/, hints: ["insurance"] },
  { pattern: /\b(personal care|salon|grooming)\b/, hints: ["personal", "salon", "grooming"] },
  { pattern: /\b(gifts?|donations?|charity)\b/, hints: ["gift", "donation", "charity"] },
];

export function matchCategories(text: string, categoryNames: string[]): string[] {
  const q = text.toLowerCase();
  const found = new Set<string>();
  for (const t of TOPIC_HINTS) {
    if (!t.pattern.test(q)) continue;
    for (const name of categoryNames) if (t.hints.some((h) => name.toLowerCase().includes(h))) found.add(name);
  }
  // The user's own category names, written in the question ("how much on Pet Care").
  for (const name of categoryNames) {
    const n = name.toLowerCase().trim();
    if (n.length >= 3 && new RegExp(`\\b${n.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\b`).test(q)) found.add(name);
  }
  return [...found];
}

/** A merchant the user named ("how much on Swiggy") that appears in their rows. */
export function matchMerchant(text: string, rows: readonly SpendingTx[]): string | null {
  const q = text.toLowerCase();
  const counts = new Map<string, number>();
  for (const r of rows) {
    const mname = (r.merchant ?? "").trim();
    if (mname.length < 3) continue;
    const first = mname.toLowerCase().split(/[^a-z0-9]+/).find((w) => w.length >= 4);
    if (first && new RegExp(`\\b${first}\\b`).test(q)) counts.set(first, (counts.get(first) ?? 0) + 1);
  }
  const best = [...counts.entries()].sort((a, b) => b[1] - a[1])[0];
  return best ? best[0] : null;
}

export const isTopCategoriesQuestion = (q: string): boolean =>
  /\b(top|biggest|largest|highest|main|major)\s*(\d+|three|five|few)?\s*(spending\s+|expense\s+)?categor(?:y|ies)\b|\bwhich categor(?:y|ies)\b|\bwhere (?:do|did|does) (?:i|my money)\b[^?]{0,20}\b(spend|go)\b|\bcategor(?:y|ies)\s+(?:wise|breakdown)\b|\bspending by category\b/i.test(q);

export const isCategorySpendQuestion = (q: string, categoryNames: string[]): boolean =>
  /\b(spend|spent|spending|expenses?|expense|kharcha|cost me|paid for|pay for)\b/i.test(q) && (matchCategories(q, categoryNames).length > 0 || isTopCategoriesQuestion(q));

/** Old entries can hold a raw bank narration ("Uber INDIA-uber.india@axis-…-43459"); show the clean name. */
function displayMerchant(m: string | null): string {
  const raw = (m ?? "").trim();
  if (!raw) return "Unnamed";
  const clean = normalizeMerchantText(raw);
  return clean || raw;
}

const inRange = (d: Date, from: Date, to: Date) => d >= from && d < to;
/** "this month (…)" and "last month" read without "in"; "in October 2026", "in the last 3 months" need it. */
const inP = (label: string) => (/^(this|last) month/.test(label) ? label : `in ${label}`);
const sum = (rows: readonly SpendingTx[]) => rows.reduce((s, r) => s + r.amount, 0);

export interface CategorySpendAnswer {
  text: string;
  handled: boolean;
  figures: { label: string; value: string }[];
}

export function answerCategorySpending(question: string, rows: readonly SpendingTx[], now: Date = new Date()): CategorySpendAnswer {
  const period = periodFromText(question, now);
  const cur = rows.filter((r) => inRange(r.date, period.from, period.to));
  const prev = rows.filter((r) => inRange(r.date, period.prevFrom, period.prevTo));
  const total = sum(cur);
  const figures: CategorySpendAnswer["figures"] = [{ label: `Total spending, ${period.label}`, value: formatMoney(total) }];
  const categoryNames = [...new Set(rows.map((r) => r.category))];
  const partial = period.to > now && period.from <= now ? " so far" : "";

  if (isTopCategoriesQuestion(question)) {
    const nWord = question.match(/\btop\s*(\d+|three|five)\b/i)?.[1]?.toLowerCase();
    const n = nWord === "three" ? 3 : nWord === "five" ? 5 : nWord ? Math.min(10, Number(nWord)) : 5;
    const byCat = new Map<string, number>();
    for (const r of cur) byCat.set(r.category, (byCat.get(r.category) ?? 0) + r.amount);
    const prevByCat = new Map<string, number>();
    for (const r of prev) prevByCat.set(r.category, (prevByCat.get(r.category) ?? 0) + r.amount);
    const ranked = [...byCat.entries()].sort((a, b) => b[1] - a[1]).slice(0, n);
    if (ranked.length === 0) return { text: `No spending is recorded for ${period.label}.`, handled: true, figures };
    const lines = [
      `## Top ${ranked.length} spending categories — ${period.label}${partial}`,
      "",
      "| # | Category | Spent | Share | vs " + period.prevLabel + " |",
      "|---|---|---:|---:|---:|",
      ...ranked.map(([cat, amt], i) => {
        const before = prevByCat.get(cat) ?? 0;
        const change = before > 0 ? `${amt >= before ? "+" : ""}${Math.round(((amt - before) / before) * 100)}%` : "new";
        figures.push({ label: `${cat}, ${period.label}`, value: formatMoney(amt) });
        return `| ${i + 1} | ${cat} | ${formatMoney(amt)} | ${total > 0 ? Math.round((amt / total) * 100) : 0}% | ${change} |`;
      }),
      "",
      `Total spending ${inP(period.label)}: ${formatMoney(total)} across ${byCat.size} categories. SIPs, investments and emergency-fund transfers are not counted as spending.`,
    ];
    return { text: lines.join("\n"), handled: true, figures };
  }

  // A merchant the user named and actually paid ("Swiggy") is more precise than its category ("Food").
  const merchant = matchMerchant(question, rows);
  const cats = merchant ? [] : matchCategories(question, categoryNames);
  if (cats.length === 0 && !merchant) return { text: "", handled: false, figures };

  const pick = (rs: readonly SpendingTx[]) =>
    merchant ? rs.filter((r) => (r.merchant ?? "").toLowerCase().includes(merchant)) : rs.filter((r) => cats.includes(r.category));
  const mine = pick(cur);
  const before = pick(prev);
  const amt = sum(mine);
  const prevAmt = sum(before);
  const subject = merchant ? merchant.charAt(0).toUpperCase() + merchant.slice(1) : cats.join(" + ");
  figures.push({ label: `${subject}, ${period.label}`, value: formatMoney(amt) }, { label: `${subject}, ${period.prevLabel}`, value: formatMoney(prevAmt) });

  if (mine.length === 0) {
    // Nothing in the period: say when it was last recorded, so "no spending" is not mistaken for "never".
    const earlier = pick(rows.filter((r) => r.date < period.from)).sort((a, b) => b.date.getTime() - a.date.getTime());
    const lastMonth = earlier[0] ? monthName(new Date(Date.UTC(earlier[0].date.getUTCFullYear(), earlier[0].date.getUTCMonth(), 1))) : null;
    const lastAmt = lastMonth ? sum(earlier.filter((r) => monthName(new Date(Date.UTC(r.date.getUTCFullYear(), r.date.getUTCMonth(), 1))) === lastMonth)) : 0;
    const lastNote = prevAmt > 0 ? `It was ${formatMoney(prevAmt)} ${inP(period.prevLabel)}.` : lastMonth ? `The last ${subject} spending recorded was ${formatMoney(lastAmt)} in ${lastMonth}.` : "";
    return {
      text: `You have no ${subject} spending recorded for ${period.label}${partial}. ${lastNote}`.trim(),
      handled: true,
      figures,
    };
  }
  const change = prevAmt > 0 ? ` That is ${amt >= prevAmt ? "up" : "down"} ${Math.abs(Math.round(((amt - prevAmt) / prevAmt) * 100))}% from ${formatMoney(prevAmt)} ${inP(period.prevLabel)}.` : "";
  const share = total > 0 ? ` It is ${Math.round((amt / total) * 100)}% of your ${formatMoney(total)} total spending.` : "";
  const top = new Map<string, number>();
  for (const r of mine) {
    const k = displayMerchant(r.merchant);
    top.set(k, (top.get(k) ?? 0) + r.amount);
  }
  const topLines = [...top.entries()].sort((a, b) => b[1] - a[1]).slice(0, 5).map(([k, v]) => `• ${k}: ${formatMoney(v)}`);
  const lines = [
    `You spent **${formatMoney(amt)} on ${subject}** ${inP(period.label)}${partial}, across ${mine.length} transaction${mine.length === 1 ? "" : "s"}.${change}${share}`,
    ...(topLines.length > 1 || merchant === null ? ["", "Where it went:", ...topLines] : []),
  ];
  return { text: lines.join("\n"), handled: true, figures };
}

/** Small cash purchase (a phone, laptop, trip): no loan, just savings and monthly surplus. */
export interface SmallPurchaseInput {
  price: number;
  cashForPurchase: number; // liquid cash minus emergency shortfall and a one-month buffer
  freeAfterCommitments: number | null; // monthly surplus after spending, EMIs, SIPs and goals
  monthlyIncome: number | null;
  emergencyGap: number;
}

export function smallPurchaseVerdict(i: SmallPurchaseInput): { verdict: "yes" | "save_first" | "not_yet"; text: string } {
  const p = formatMoney(i.price);
  const shareOfIncome = i.monthlyIncome && i.monthlyIncome > 0 ? Math.round((i.price / i.monthlyIncome) * 100) : null;
  const incomeNote = shareOfIncome !== null ? ` It is about ${shareOfIncome}% of one month's income.` : "";
  const emergencyNote = i.emergencyGap > 0 ? ` (Your emergency fund is short by ${formatMoney(i.emergencyGap)}, so that money is kept aside first.)` : "";
  if (i.cashForPurchase >= i.price) {
    return {
      verdict: "yes",
      text: `**Yes — you can pay ${p} from your savings** without touching your emergency fund or the one month of spending kept in the bank. About ${formatMoney(i.cashForPurchase - i.price)} of spare cash would remain.${incomeNote}${emergencyNote}`,
    };
  }
  const free = i.freeAfterCommitments ?? 0;
  if (free > 0) {
    const months = Math.ceil((i.price - i.cashForPurchase) / free);
    return {
      verdict: "save_first",
      text: `**Not from spare cash today, but within about ${months} month${months === 1 ? "" : "s"}.** You have ${formatMoney(i.cashForPurchase)} of spare cash now and about ${formatMoney(free)} left each month after spending, EMIs, SIPs and goal contributions.${incomeNote}${emergencyNote} Buying on EMI or credit now would eat into your emergency cushion.`,
    };
  }
  return {
    verdict: "not_yet",
    text: `**Not right now.** There is no spare cash after keeping your emergency fund and one month of spending aside, and nothing is left over each month after your commitments.${incomeNote}${emergencyNote} Cutting a category or pausing a non-essential subscription would be the first step.`,
  };
}
