import { MERCHANT_NOISE_PATTERNS } from "../copilot-ingestion.constants";

/** Strips common statement noise (POS/UPI/NEFT prefixes, trailing reference numbers,
 * masked card suffixes) and normalizes whitespace/casing for display — the
 * mechanical part of "merchant normalization" that's genuinely rule-based, not a
 * model guess. Returns a title-cased, trimmed string; e.g. "POS AMAZON.IN 4829102"
 * → "Amazon.in". */
// Statement narrations pack several fields into one string, separated by "-" or "/":
//   "UPI-SWIGGY-swiggy@icici-ICIC0000103-434512345678"  ->  "SWIGGY"
//   "UPI/DR/434512345678/SWIGGY/YESB/swiggy@yesb/Payment" -> "SWIGGY"
//   "POS 4521XXXXXXXX8812 DMART AVENUE SUPERMARKET"       -> "DMART AVENUE SUPERMARKET"
// Fields that are never the merchant are dropped: payment-rail words, UPI handles (x@y), IFSC codes, bank short codes,
// reference numbers and masked card numbers. If nothing would be left, the original text is kept.
const RAIL_TOKENS = new Set(["upi", "dr", "cr", "p2m", "p2a", "neft", "imps", "rtgs", "ach", "ach d", "ach dr", "nach", "bil", "onl", "pos", "ecom", "mmt", "payment", "paid", "pay", "txn", "ref", "upi dr", "upi cr", "neft dr", "neft cr", "imps dr", "imps cr", "to", "by"]);
const BANK_CODES = new Set(["yesb", "hdfc", "icic", "utib", "sbin", "kkbk", "punb", "barb", "idib", "ioba", "cnrb", "ubin", "indb", "fdrl", "ratn", "aubl", "idfb", "pytm", "airp", "jiop", "ibkl", "cbin", "bkid", "mahb", "ucba", "psib", "kvbl", "sibl", "tmbl", "dlxb", "csbk", "esfb"]);
function isNoiseToken(token: string): boolean {
  const t = token.trim().toLowerCase();
  if (!t) return true;
  if (RAIL_TOKENS.has(t)) return true;
  if (t.includes("@")) return true; // UPI handle
  if (/^[a-z]{4}0[a-z0-9]{6}$/i.test(t)) return true; // IFSC
  if (BANK_CODES.has(t)) return true;
  if (/^[a-z]{0,4}\d{5,}[a-z0-9]*$/i.test(t) || /^\d+$/.test(t)) return true; // reference numbers (SIP000123, 434512345678)
  if (/x{3,}/i.test(t) && /\d/.test(t)) return true; // masked card
  return false;
}
export function stripNarrationFields(raw: string): string {
  const withoutCards = raw.replace(/\b\d{0,6}[xX*]{4,}\d{0,4}\b/g, " ");
  if (!/[-/]/.test(withoutCards)) return withoutCards.replace(/\s+/g, " ").trim();
  const kept = withoutCards
    .split(/[-/]/)
    .map((t) => t.replace(/\s+/g, " ").trim())
    .filter((t) => !isNoiseToken(t));
  return kept.length ? kept.join(" ") : raw;
}

export function normalizeMerchantText(raw: string): string {
  let cleaned = stripNarrationFields(raw);
  for (const pattern of MERCHANT_NOISE_PATTERNS) {
    cleaned = cleaned.replace(pattern, "");
  }
  cleaned = cleaned.replace(/\s+/g, " ").trim();

  if (!cleaned) return raw.trim();

  // Title-case each word, but leave words that are already mixed-case (e.g.
  // "Amazon.in", "PayTM") untouched — a blunt toUpperCase-then-titlecase would
  // destroy a merchant's actual stylization.
  return cleaned
    .split(" ")
    .map((word) => (word === word.toUpperCase() ? capitalize(word.toLowerCase()) : word))
    .join(" ");
}

function capitalize(word: string): string {
  return word.length === 0 ? word : word[0].toUpperCase() + word.slice(1);
}

/** Groups a batch of raw merchant strings by their normalized form — used to spot
 * that "POS AMAZON.IN 4829102" and "POS AMAZON.IN 5810293" (different trailing
 * reference numbers) are the same merchant, purely from the deterministic
 * normalization, before any model is involved. */
export function groupByNormalizedMerchant<T extends { merchantRaw: string }>(items: T[]): Map<string, T[]> {
  const groups = new Map<string, T[]>();
  for (const item of items) {
    const key = normalizeMerchantText(item.merchantRaw).toLowerCase();
    const list = groups.get(key) ?? [];
    list.push(item);
    groups.set(key, list);
  }
  return groups;
}
