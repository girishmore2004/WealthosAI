// Light, deterministic clean-up of a user message BEFORE intent rules and the planner read it. Real messages arrive with
// phone-keyboard punctuation ("Tell.me.about this image"), joined words ("aplan") and common misspellings ("detaield").
// Only the copy used for understanding is normalised; tools that extract amounts and names still see the original text.

const TYPOS: [RegExp, string][] = [
  [/\baplan\b/gi, "a plan"],
  [/\bagoal\b/gi, "a goal"],
  [/\bdeta(?:ie|ei|il|li)e?ld\b|\bdetial(?:ed)?\b|\bdetaile\b|\bdetailled\b/gi, "detailed"],
  [/\bexpen[cs]e?s\b/gi, "expenses"],
  [/\bexpen[cs]e\b/gi, "expense"],
  [/\binvesments\b|\binvestmetns\b/gi, "investments"],
  [/\binvesment\b|\binvestmet\b/gi, "investment"],
  [/\bin(?:s|c)ur(?:a|e)n?ce\b|\binsuar?nce\b|\binsurace\b/gi, "insurance"],
  [/\bprem(?:i|iu)?mum\b|\bpremiun\b|\bpremeum\b/gi, "premium"],
  [/\bsallary\b|\bsalery\b/gi, "salary"],
  [/\bafordable\b/gi, "affordable"],
  [/\baford\b/gi, "afford"],
  [/\bmonthy\b|\bmnthly\b/gi, "monthly"],
  [/\bmnths?\b/gi, "month"],
  [/\bhw\b/gi, "how"],
  [/\bwat\b/gi, "what"],
  [/\bplz\b|\bpls\b/gi, "please"],
  [/\bto-do\b|\btodo\b/gi, "to-do"],
];

export function normalizeMessage(raw: string): string {
  let t = (raw ?? "").normalize("NFKC");
  t = t.replace(/[“”]/g, '"').replace(/[‘’]/g, "'");
  // "Tell.me.about" -> "Tell me about" (a dot BETWEEN letters is never sentence punctuation; "1.5" and "5." are kept).
  t = t.replace(/(?<=[A-Za-z])\.(?=[A-Za-z])/g, " ");
  // "50lakh" -> "50 lakh", "5k" stays.
  t = t.replace(/(\d)(lakhs?|lacs?|crores?|cr)\b/gi, "$1 $2");
  for (const [re, rep] of TYPOS) t = t.replace(re, rep);
  return t.replace(/\s+/g, " ").trim();
}
