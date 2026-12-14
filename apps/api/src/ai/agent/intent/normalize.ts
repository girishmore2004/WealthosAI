// Language understanding front-end for the agent: turns a real-world message into a clean, canonical English sentence BEFORE
// the intent rules and the planner read it. Measured against a 1,000+ query corpus (test/agent/fixtures/nlu-corpus.json),
// the main sources of misunderstanding were, in order: typos in key words, lead-in fillers ("hey, ok so…", "can you…"),
// Hinglish (verb at the end: "sab paid mark kar do"), shorthand ("wat", "u", "exp") and phone punctuation ("Tell.me.about").
//
// Pipeline (all deterministic, no model): unicode/punctuation clean-up -> Hinglish rewrite -> shorthand -> known typos ->
// fuzzy correction of finance vocabulary -> filler stripping. Only the copy used for UNDERSTANDING is normalised; tools that
// extract amounts, names and dates still read the user's original words.

// --- 1. basic clean-up -------------------------------------------------------------------------------------------------
export function basicClean(raw: string): string {
  let t = (raw ?? "").normalize("NFKC");
  t = t.replace(/[“”]/g, '"').replace(/[‘’]/g, "'");
  t = t.replace(/(?<=[A-Za-z])\.(?=[A-Za-z])/g, " "); // "Tell.me.about" -> "Tell me about" ("1.5" kept)
  t = t.replace(/(\d)(lakhs?|lacs?|crores?|cr)\b/gi, "$1 $2"); // "50lakh" -> "50 lakh"
  return t.replace(/\s+/g, " ").trim();
}

// --- 2. Hinglish -------------------------------------------------------------------------------------------------------
const HINGLISH_MARKER = /\b(karo|kar do|kardo|kijiye|dikhao|dikha do|batao|bata do|banao|bana do|mera|meri|mere|mujhe|kitna|kitni|kitne|kharcha|kharch|kharche|bachat|kamai|paise|paisa|ghar|gaadi|gadi|agar|kya|hai|hain|hoon|mahine|saal|sakta|sakti|sakte|wapas|lene|chahiye|sab|sabhi|saare|sari|nayi|naya|naye|hua|hui|toh|liye|wala|wali)\b/i;
const HINGLISH_PHRASES: [RegExp, string][] = [
  [/\bis mahine\b/gi, "this month"],
  [/\bpichle mahine\b|\bpichhle mahine\b|\bpichla mahina\b/gi, "last month"],
  [/\bis saal\b/gi, "this year"],
  [/\bkya hoga\b|\bkya hoega\b/gi, "what happens"],
  [/\bkis(?:se|ko|ne) (?:se )?paise (?:lene|wapas lene) (?:hai|hain)\b|\bkaun (?:mujhe )?paise (?:dene|lautane) wala (?:hai|hain)\b/gi, "who owes me money"],
  [/\bwapas (?:kar|de|lauta) (?:diya|diye|di)\b|\blauta (?:diya|diye)\b/gi, "paid back"],
  [/\bbadh jaye\b|\bbadh jaaye\b|\bbadhe\b|\bbadhti hai\b/gi, "increases"],
  [/\bkam ho jaye\b|\bghat jaye\b|\bkam ho jaaye\b/gi, "decreases"],
  [/\bke liye\b|\bkeliye\b/gi, "for"],
  [/\b(?:le|kharid) (?:sakta|sakti|sakte) (?:hoon|hu|hain|hai)\b/gi, "CANBUY"],
  [/\bkitne tak\b/gi, "how much"],
];
const HINGLISH_WORDS: Record<string, string> = {
  mera: "my", meri: "my", mere: "my", mujhe: "me", apna: "my", apni: "my", main: "i", mai: "i", hum: "we",
  kitna: "how much", kitni: "how much", kitne: "how much", kya: "what", kaun: "who", kab: "when", kahan: "where",
  kharcha: "expense", kharch: "expense", kharche: "expenses", bachat: "savings", bacha: "saving", bachaya: "saved",
  kamai: "income", paise: "money", paisa: "money", ghar: "house", makaan: "house", gaadi: "car", gadi: "car",
  naya: "new", nayi: "new", naye: "new", sab: "all", sabhi: "all", saare: "all", sare: "all", sari: "all", saari: "all",
  pura: "full", poora: "full", puri: "full", agar: "if", toh: "then", lene: "buy", lena: "buy",
  ka: "of", ki: "of", ke: "of", mein: "in", se: "from", aur: "and", bhai: "brother", behen: "sister", dost: "friend",
  chahiye: "want", rupaye: "rupees", rupay: "rupees", wala: "", wali: "", ne: "",
  hai: "", hain: "", hoon: "", hu: "", ho: "", hua: "", hui: "", tha: "", thi: "", raha: "", rahi: "", rahe: "",
};
const VERB_FINAL = /^(.*?)\s*\b(add|delete|remove|transfer|send|approve|confirm|mark|start|create|record|buy|sell|update|change|cancel|stop|pay|paid mark|book|check|audit|analyse|analyze)\s+(?:karo|kar do|kardo|kar dijiye|kijiye|karna hai|karni hai|karna|kar)\b(.*)$/i;
const SHOW_FINAL = /^(.*?)\s*\b(dikhao|dikha do|dikhaiye|batao|bata do|bataiye|banao|bana do|banaiye)$/i;
const SHOW_MAP: Record<string, string> = { dikhao: "show", "dikha do": "show", dikhaiye: "show", batao: "tell", "bata do": "tell", bataiye: "tell", banao: "make", "bana do": "make", banaiye: "make" };

export function rewriteHinglish(text: string): string {
  if (!HINGLISH_MARKER.test(text)) return text;
  let t = text.replace(/[?.!]+$/, "");
  for (const [re, rep] of HINGLISH_PHRASES) t = t.replace(re, rep);
  // "X ko" = "to X": "mere bhai ko 5000 transfer karo" -> "to mere bhai 5000 transfer karo"
  t = t.replace(/\b((?:mere|meri|mera|apne|uske|us)\s+)?(\w+)\s+ko\b/gi, (_m, det: string | undefined, noun: string) => `to ${det ?? ""}${noun}`);
  // Verb at the end -> verb first: "sab paid mark kar do" -> "mark sab paid"
  const vf = t.match(VERB_FINAL);
  if (vf) {
    const paidMark = vf[2].toLowerCase() === "paid mark";
    t = `${paidMark ? "mark" : vf[2]} ${vf[1]}${paidMark ? " paid" : ""}${vf[3] ? ` ${vf[3].trim()}` : ""}`;
  }
  const sf = t.match(SHOW_FINAL);
  if (sf) t = `${SHOW_MAP[sf[2].toLowerCase()] ?? sf[2]} ${sf[1]}`;
  t = t.replace(/\b[a-z]+\b/gi, (w) => (Object.prototype.hasOwnProperty.call(HINGLISH_WORDS, w.toLowerCase()) ? HINGLISH_WORDS[w.toLowerCase()] : w));
  // "what i car CANBUY" / "how much of car CANBUY" -> "can i buy ..."
  if (/\bCANBUY\b/.test(t)) t = `can i buy ${t.replace(/\bCANBUY\b/g, "").replace(/\b(what|i)\b\s*/gi, "")}`;
  return t.replace(/\s+/g, " ").trim();
}

// --- 3. shorthand and known misspellings ------------------------------------------------------------------------------------
const SHORTHAND: [RegExp, string][] = [
  [/\bu\b/gi, "you"], [/\bur\b/gi, "your"], [/\bwat\b|\bwht\b/gi, "what"], [/\bhw\b/gi, "how"], [/\bplz\b|\bpls\b|\bplss\b/gi, "please"],
  [/\bthx\b|\bty\b/gi, "thanks"], [/\bexp\b/gi, "expense"], [/\bamt\b/gi, "amount"], [/\bmnths?\b/gi, "month"], [/\byrs?\b/gi, "years"],
  [/\binv\b/gi, "investment"], [/\bbal\b/gi, "balance"], [/\bacc?t\b/gi, "account"], [/\bnetworth\b/gi, "net worth"],
  [/\bbcoz\b|\bcoz\b|\bcuz\b/gi, "because"],
];
const TYPOS: [RegExp, string][] = [
  [/\baplan\b/gi, "a plan"], [/\bagoal\b/gi, "a goal"],
  [/\bdeta(?:ie|ei|il|li)e?ld\b|\bdetial(?:ed)?\b|\bdetaile\b|\bdetailled\b/gi, "detailed"],
  [/\bexpen[cs]e?s\b/gi, "expenses"], [/\bexpen[cs]e\b/gi, "expense"],
  [/\binvesments\b|\binvestmetns\b/gi, "investments"], [/\binvesment\b|\binvestmet\b/gi, "investment"],
  [/\bin(?:s|c)ur(?:a|e)n?ce\b|\binsuar?nce\b|\binsurace\b/gi, "insurance"],
  [/\bprem(?:i|iu)?mum\b|\bpremiun\b|\bpremeum\b/gi, "premium"],
  [/\bsallary\b|\bsalery\b/gi, "salary"], [/\bafordable\b/gi, "affordable"], [/\baford\b/gi, "afford"],
  [/\bmonthy\b|\bmnthly\b/gi, "monthly"], [/\bto-do\b|\btodo\b/gi, "to-do"],
];

// --- 4. fuzzy correction of finance vocabulary ------------------------------------------------------------------------------
const LEXICON = [
  "expense", "expenses", "spending", "spend", "spent", "insurance", "premium", "premiums", "investment", "investments", "invest", "invested",
  "portfolio", "salary", "income", "savings", "saving", "emergency", "afford", "affordable", "budget", "maximum", "approve", "approved",
  "pending", "house", "plan", "plans", "goal", "goals", "gold", "loan", "loans", "worth", "receivable", "receivables", "document", "documents",
  "statement", "statements", "transactions", "transaction", "unusual", "analysis", "analyse", "analyze", "policy", "policies", "payment", "payments",
  "retirement", "education", "vacation", "reminder", "remind", "update", "extend", "create", "record", "change", "increase", "reduce", "groceries",
  "monthly", "interest", "mutual", "summarise", "summarize", "processing", "finances", "financial", "patterns", "habits", "property", "apartment",
  "minimum", "previous", "compare", "forecast", "liabilities", "assets", "contribution", "instalment", "installment", "renew",
  "overview", "summary", "details", "status", "action", "center", "approval", "confirm", "everything", "returned", "borrowed",
];
const LEX_SET = new Set(LEXICON);
/** Real words that sit one edit away from a finance word and must never be "corrected". */
const KEEP = new Set([
  "plain", "plane", "plant", "planet", "goat", "coal", "good", "load", "loads", "lean", "loin", "horse", "mouse", "hose", "worse", "north", "forth",
  "spenders", "pendant", "opening", "pension", "budge", "reduced", "creates", "changed", "changes", "records", "recorded", "updates", "updated",
  "remain", "remains", "reminders", "planned", "planning", "loaned", "states", "state", "actions", "centre", "detail", "asset", "lend", "lent",
  "rent", "rents", "went", "sent", "salt", "worthy", "with", "will", "what", "when", "where", "which", "while", "hour", "hours", "home", "homes",
  "hope", "paid", "pays", "plus", "play", "plays", "please", "pleased", "polite", "police", "polio", "poll", "goes", "golf", "gone", "growth",
  "spends", "spender", "invests", "incomes", "savers", "assess", "assist", "status", "stats", "scenario", "secure", "summer", "summon",
  "send", "sends", "sending", "standing", "sell", "sells", "selling", "sale", "sales", "share", "shares", "trade", "trades", "wire", "remit",
  "delete", "erase", "remove", "lend", "lends", "tend", "mend", "bend", "spell", "speed", "spare", "space", "goods", "golden", "internet", "interests", "expensive", "expected", "expert", "pendrive", "insure", "insured", "policeman", "planner", "goalkeeper", "manage",
]);

function osaDistance(a: string, b: string): number {
  const d: number[][] = Array.from({ length: a.length + 1 }, (_, i) => [i, ...Array(b.length).fill(0)]);
  for (let j = 1; j <= b.length; j++) d[0][j] = j;
  for (let i = 1; i <= a.length; i++) {
    for (let j = 1; j <= b.length; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      d[i][j] = Math.min(d[i - 1][j] + 1, d[i][j - 1] + 1, d[i - 1][j - 1] + cost);
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) d[i][j] = Math.min(d[i][j], d[i - 2][j - 2] + 1);
    }
  }
  return d[a.length][b.length];
}

/** Closest finance word to a misspelt token, or null when there is no single clear match. */
export function correctWord(word: string): string | null {
  const w = word.toLowerCase();
  if (w.length < 4 || LEX_SET.has(w) || KEEP.has(w) || !/^[a-z]+$/.test(w)) return null;
  // One edit for any word; two edits only for long words whose first two letters and last letter are intact
  // ("stament" -> "statement"), so a real word like "standing" can never become "spending".
  const max = w.length >= 7 ? 2 : 1;
  let best: string | null = null;
  let bestD = Infinity;
  let tie = false;
  for (const lex of LEX_SET) {
    if (Math.abs(lex.length - w.length) > max || lex[0] !== w[0]) continue; // first letter is almost never the typo
    const dist = osaDistance(w, lex);
    if (dist === 2 && (lex.slice(0, 2) !== w.slice(0, 2) || lex[lex.length - 1] !== w[w.length - 1])) continue;
    if (dist < bestD) { best = lex; bestD = dist; tie = false; }
    else if (dist === bestD && best !== lex) {
      // "expenss" is one edit from both "expense" and "expenses": same word, keep the shorter form.
      if (best && (lex.startsWith(best) || best.startsWith(lex))) best = best.length <= lex.length ? best : lex;
      else tie = true;
    }
  }
  return best && bestD <= max && !tie ? best : null;
}

export function fuzzyCorrect(text: string): string {
  return text.replace(/\b[A-Za-z]{4,}\b/g, (w) => correctWord(w) ?? w);
}

// --- 5. fillers ----------------------------------------------------------------------------------------------------------
const LEAD_FILLER = /^(?:(?:hey|hi|hello|hii+|ok(?:ay)?|so|bro|dude|yaar|umm+|uh+|hmm+|basically|listen|quick question|one question|please|kindly|actually|also|well|dear|sir|madam|can you(?: please)?|could you(?: please)?|would you(?: please)?|will you|i want you to|i need you to|i would like you to)\b[\s,:!.-]*)+/i;
const TRAIL_FILLER = /(?:[\s,]*\b(?:thanks|thank you|thanks a lot|asap|please|bro|yaar|sir)\b[\s!.]*|\s*[!?]{2,})+$/i;

export function stripFillers(text: string): string {
  const stripped = text.replace(LEAD_FILLER, "").replace(TRAIL_FILLER, (m) => (/\?/.test(m) ? "?" : "")).trim();
  return stripped.length >= 2 ? stripped : text;
}

/** Full understanding pipeline. */
export function normalizeMessage(raw: string): string {
  let t = basicClean(raw);
  t = rewriteHinglish(t);
  for (const [re, rep] of SHORTHAND) t = t.replace(re, rep);
  for (const [re, rep] of TYPOS) t = t.replace(re, rep);
  t = fuzzyCorrect(t);
  t = stripFillers(t);
  return t.replace(/\s+/g, " ").trim();
}
