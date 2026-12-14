// Pulls the useful, clearly-labelled lines out of an insurance policy document's text (sum insured, waiting periods,
// co-pay, room rent, bonuses, riders…), so the agent can describe every policy even when no model is available.
// Lines are QUOTED as they appear (only whitespace is tidied); nothing is rewritten or inferred.

const FEATURES: { label: string; pattern: RegExp }[] = [
  { label: "Plan", pattern: /\b(plan name|product name|name of (?:the )?(?:plan|product)|policy name)\b/i },
  { label: "Cover", pattern: /\b(sum insured|sum assured|basic sum|cover(?:age)? amount|death benefit)\b/i },
  { label: "Policy period", pattern: /\b(policy period|period of insurance|policy term|premium paying term|date of commencement|expiry date|maturity date)\b/i },
  { label: "Premium", pattern: /\b(total premium|premium amount|annual premium|modal premium|premium payable|installment premium)\b/i },
  { label: "Waiting period", pattern: /\b(waiting period|pre-?existing|ped\b|initial waiting)/i },
  { label: "Co-pay / deductible", pattern: /\b(co-?pay(?:ment)?|deductible)\b/i },
  { label: "Room rent", pattern: /\b(room rent|room category|icu)\b/i },
  { label: "Bonus", pattern: /\b(no claim bonus|cumulative bonus|loyalty bonus|ncb)\b/i },
  { label: "Restore", pattern: /\b(restor(?:e|ation)|recharge|reinstatement)\b/i },
  { label: "Riders & benefits", pattern: /\b(rider|premium waiver|second medical opinion|critical illness|accidental death|day ?care|ambulance|maternity|organ donor|domiciliary|ayush|health check)\b/i },
  { label: "Exclusions", pattern: /\b(exclusion|not covered|excluded)\b/i },
  { label: "Nominee", pattern: /\bnominee\b/i },
];

// Boilerplate that matches the keywords but says nothing about this policy.
const NOISE = /\b(we shall thank you|please (?:verify|read|contact|refer)|grievance|toll[- ]free|www\.|@|irdai reg|cin\b|uin\b|in case of any discrepancy|terms and conditions apply)\b/i;

export interface PolicyHighlight { label: string; text: string }

export function policyHighlights(text: string, maxPerLabel = 2, maxTotal = 14): PolicyHighlight[] {
  const lines = String(text ?? "")
    .split(/\r?\n|(?<=\.)\s+(?=[A-Z])/)
    .map((l) => l.replace(/\[Page \d+\]\s*/g, "").replace(/\s+/g, " ").trim())
    .filter((l) => l.length >= 12 && l.length <= 220 && !NOISE.test(l));
  const out: PolicyHighlight[] = [];
  const seen = new Set<string>();
  for (const f of FEATURES) {
    let n = 0;
    for (const l of lines) {
      if (n >= maxPerLabel || out.length >= maxTotal) break;
      if (!f.pattern.test(l)) continue;
      const key = l.toLowerCase().replace(/[^a-z0-9]/g, "").slice(0, 80);
      if (seen.has(key)) continue;
      seen.add(key);
      out.push({ label: f.label, text: l });
      n += 1;
    }
  }
  return out;
}

/** Looks like an insurance policy document (by category, name or text). */
export function isPolicyDocument(d: { category: string; fileName: string; ocrText: string | null }): boolean {
  if (d.category === "INSURANCE_POLICY") return true;
  if (/polic|insur|premium/i.test(d.fileName)) return true;
  const t = (d.ocrText ?? "").slice(0, 6000);
  return /\b(sum insured|sum assured|policy (?:number|no\.?|schedule)|insured person|policyholder)\b/i.test(t);
}

export type PremiumFrequency = "MONTHLY" | "QUARTERLY" | "YEARLY";

/** What the user SAID about premium frequencies ("Aditya Birla premium is per year and others are per month").
 * Read-only: used to explain the difference from the records, never to change them. */
export function frequencyClaims(message: string, policies: { id: string; provider: string; type: string }[]): Map<string, PremiumFrequency> {
  const out = new Map<string, PremiumFrequency>();
  const freqOf = (t: string): PremiumFrequency | null =>
    /\b(per|a|each|every)\s+(year|annum)\b|\byearly\b|\bannual(?:ly)?\b|\bp\.?a\.?\b/i.test(t) ? "YEARLY" : /\b(per|a|each|every)\s+month\b|\bmonthly\b|\bp\.?m\.?\b/i.test(t) ? "MONTHLY" : /\bquarter(?:ly)?\b/i.test(t) ? "QUARTERLY" : null;
  const generic = new Set(["health", "insurance", "life", "general", "policy", "group", "parent", "term", "the", "and", "company", "limited", "ltd"]);
  const words = (p: { provider: string }) => p.provider.toLowerCase().split(/[^a-z]+/).filter((w) => w.length >= 4 && !generic.has(w));
  let othersFreq: PremiumFrequency | null = null;
  for (const clause of message.split(/\band\b|,|;|\bbut\b|\bwhile\b|\bwhereas\b/i)) {
    const f = freqOf(clause);
    if (!f) continue;
    const c = clause.toLowerCase();
    if (/\b(others?|rest|remaining|all other|baaki)\b/.test(c)) { othersFreq = f; continue; }
    const hits = policies.filter((p) => words(p).some((w) => c.includes(w)) || (/\bterm\b/.test(c) && p.type === "TERM"));
    for (const p of hits) out.set(p.id, f);
  }
  if (othersFreq && out.size > 0) for (const p of policies) if (!out.has(p.id)) out.set(p.id, othersFreq);
  return out;
}
