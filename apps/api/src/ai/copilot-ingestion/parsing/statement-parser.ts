export interface ParsedLine {
  rawLine: string;
  date: Date;
  amount: number;
  merchantRaw: string;
}

export interface StatementParseResult {
  parsed: ParsedLine[];
  /** Lines that didn't clearly contain both a date and an amount — handed to
   * `StatementUnderstandingService`'s AI fallback rather than silently dropped, and
   * still shown to the user if even that fails (see copilot-ingestion.service.ts). */
  unparsedLines: string[];
  /** Lines recognised and deliberately NOT imported as expenses: opening/closing balance and total
   * rows that carry a date and an amount (importing them would create phantom expenses), and
   * credit-only rows. Never sent to the AI fallback. */
  skippedLines?: string[];
}

const MONTH_ABBREV = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];
const MONTH_RE = "(Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)[a-z]*";

// Builds a Date only when the calendar components are real (31/02/2026 is rejected rather than silently
// rolling over into March) and the year is plausible for a bank statement.
function buildDate(year: number, monthIndex: number, day: number): Date | null {
  if (year < 100) year += 2000;
  if (year < 2000 || year > 2100) return null;
  const d = new Date(year, monthIndex, day);
  if (d.getFullYear() !== year || d.getMonth() !== monthIndex || d.getDate() !== day) return null;
  return d;
}

// Ordered by how common each format is in Indian bank/card statement exports.
// Deliberately explicit patterns rather than one clever do-everything regex — a
// pattern that matches wrong is worse than a line correctly falling through to
// unparsedLines.
const DATE_PATTERNS: { regex: RegExp; parse: (m: RegExpMatchArray) => Date | null }[] = [
  // 2026-01-15 or 2026/01/15
  { regex: /\b(\d{4})[-/](\d{1,2})[-/](\d{1,2})\b/, parse: (m) => buildDate(Number(m[1]), Number(m[2]) - 1, Number(m[3])) },
  // 15-01-2026, 15/01/2026 or 15.01.2026 (day-month-year, the common Indian statement format)
  { regex: /\b(\d{1,2})[-/.](\d{1,2})[-/.](\d{4})\b/, parse: (m) => buildDate(Number(m[3]), Number(m[2]) - 1, Number(m[1])) },
  // 15 Jan 2026 / 15-Jan-2026 / 15/Jan/2026 / 15 January 2026
  {
    regex: new RegExp(`\\b(\\d{1,2})[\\s/-]${MONTH_RE}[\\s/,-]+(\\d{4})\\b`, "i"),
    parse: (m) => buildDate(Number(m[3]), MONTH_ABBREV.indexOf(m[2].slice(0, 3).toLowerCase()), Number(m[1])),
  },
  // Jan 15, 2026 / January 15 2026
  {
    regex: new RegExp(`\\b${MONTH_RE}\\s+(\\d{1,2})(?:st|nd|rd|th)?,?\\s+(\\d{4})\\b`, "i"),
    parse: (m) => buildDate(Number(m[3]), MONTH_ABBREV.indexOf(m[1].slice(0, 3).toLowerCase()), Number(m[2])),
  },
  // 15 Jan 26 / 15-Jan-26 (two-digit year)
  {
    regex: new RegExp(`\\b(\\d{1,2})[\\s/-]${MONTH_RE}[\\s/-](\\d{2})\\b`, "i"),
    parse: (m) => buildDate(Number(m[3]), MONTH_ABBREV.indexOf(m[2].slice(0, 3).toLowerCase()), Number(m[1])),
  },
  // 15/01/26 or 15-01-26 (two-digit year, tried last so a four-digit year always wins)
  { regex: /\b(\d{1,2})[-/](\d{1,2})[-/](\d{2})\b(?!\d)/, parse: (m) => buildDate(Number(m[3]), Number(m[2]) - 1, Number(m[1])) },
];

// An amount: optional ₹/Rs/INR prefix, then either grouped thousands (1,24,900 / 12,345.50), or a plain
// number with decimals, or a plain integer that carries a currency marker. Optional Dr/Cr suffix.
// Plain integers WITHOUT a marker are never amounts (they are reference numbers: "4829102").
const AMOUNT_GLOBAL =
  /(?:(₹|Rs\.?\s?|INR\s?)(-?\d[\d,]*(?:\.\d{1,2})?)|(-?\d{1,3}(?:,\d{2,3})+(?:\.\d{1,2})?|-?\d+\.\d{1,2}))\s*(Dr|Cr)?\b/gi;

// Rows that describe the statement, not a transaction, even though they contain a date and a number.
const NON_TRANSACTION_ROW =
  /\b(start|due|statement|payment due|next due|maturity|renewal|issue|expiry|policy)\s+date\s*:|\b(sum assured|policy no|minimum (?:amount )?due|total (?:amount )?due|credit limit|available (?:credit )?limit|cash limit|premium amount)\s*:|\b(opening|closing|available|ledger|running)\s+balance\b|\bbalance\s+(b\/?f|c\/?f|brought forward|carried forward)\b|\b(brought|carried)\s+forward\b|\btotal\s+(debits?|credits?|withdrawals?|deposits?)\b|\bstatement\s+(period|date|summary)\b|\bgrand total\b/i;
// Page markers inserted by the PDF/OCR step and empty-page notes: not statement content at all.
const PAGE_MARKER = /^-{2,}\s*page\s+\d+\s*-{2,}$|^\(no text detected[^)]*\)$/i;

interface FoundAmount {
  value: number;
  marker: "dr" | "cr" | null;
  raw: string;
}

function findAmounts(text: string): FoundAmount[] {
  const found: FoundAmount[] = [];
  for (const m of text.matchAll(AMOUNT_GLOBAL)) {
    const numeric = (m[2] ?? m[3] ?? "").replace(/,/g, "");
    const value = parseFloat(numeric);
    if (Number.isNaN(value)) continue;
    found.push({ value, marker: m[4] ? (m[4].toLowerCase() as "dr" | "cr") : null, raw: m[0] });
  }
  return found;
}

// Money coming IN, recognised from the narration when the running balance cannot settle it (e.g. garbled OCR digits).
// "credit card" payments are money OUT and are excluded.
const CREDIT_NARRATION =
  /\b(salary|sal cr|interest (?:credited|paid|earned)|int\.?\s?(?:cr|credit)|refund|reversal|reversed|cashback|cash back|(?:neft|imps|upi|rtgs|nach|ach)[\s/-]?cr\b|by transfer|by clearing|credited|dividend|money received|received from)\b/i;
const NOT_CREDIT = /\bcredit\s*card\b|\bcc\s*(?:payment|bill)\b/i;
const OPENING_ROW = /\b(opening balance|balance\s+(?:b\/?f|brought forward)|brought forward)\b/i;
const ANY_DATE_TOKEN = /\b\d{1,2}[-/.]\d{1,2}[-/.]\d{2,4}\b|\b\d{4}[-/]\d{1,2}[-/]\d{1,2}\b|\b\d{1,2}[\s/-](?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)[a-z]*[\s/,-]+\d{2,4}\b/gi;

interface Candidate {
  line: string;
  date: Date;
  amount: number;
  balance: number | null;
  merchantRaw: string;
  marker: "dr" | "cr-trailing" | null;
  negative: boolean;
}

/** Lines worth sending to the AI fallback: only lines that carry an amount. Bank letterheads, column headings and
 * addresses ("WealthOS Demo Bank", "Txn Date Description Debit Credit Balance") have no amount and can never be a
 * transaction, but offering them still cost a full AI call (often 5-20 s) on every upload. When nothing is left
 * after this filter the AI call is skipped entirely. */
export function linesWorthAiFallback(unparsedLines: string[]): string[] {
  return unparsedLines.filter((line) => findAmounts(line.replace(ANY_DATE_TOKEN, " ")).some((a) => Math.abs(a.value) > 0));
}

export function parseStatementText(rawText: string): StatementParseResult {
  const result = parseStatementLines(rawText);
  // Receipts and payment screenshots spread one transaction over several lines ("Date: 14/12/2026" … "TOTAL Rs. 672.00").
  // Only when the line reader found nothing, try reading the whole text as ONE transaction.
  if (result.parsed.length === 0) {
    const single = parseSingleTransaction(rawText);
    if (single) return { parsed: [single], unparsedLines: [], skippedLines: result.skippedLines };
  }
  return result;
}

function parseStatementLines(rawText: string): StatementParseResult {
  const lines = rawText
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l.length > 0 && !PAGE_MARKER.test(l));

  const unparsedLines: string[] = [];
  const skippedLines: string[] = [];
  const candidates: Candidate[] = [];
  let openingBalance: number | null = null;

  for (const line of lines) {
    const dateMatch = matchDate(line);
    // Amounts are searched with the date removed, so "15.01.2026" is never read as a decimal amount.
    const withoutDate = dateMatch ? line.replace(dateMatch.raw, " ") : line;
    const amounts = findAmounts(withoutDate.replace(ANY_DATE_TOKEN, " "));

    // The opening balance seeds the running-balance check below (it is never imported).
    if (OPENING_ROW.test(line) && amounts.length > 0) {
      openingBalance = Math.abs(amounts[amounts.length - 1].value);
      if (dateMatch) skippedLines.push(line);
      else unparsedLines.push(line);
      continue;
    }

    if (!dateMatch || amounts.length === 0) {
      unparsedLines.push(line);
      continue;
    }

    // Balance / total / label rows have a date and a number but are not spending.
    if (NON_TRANSACTION_ROW.test(line)) {
      skippedLines.push(line);
      continue;
    }

    // Pick the transaction amount. Statements often end a row with the running balance, so with several
    // amounts and no Dr/Cr marker the LAST one is the balance and the first is the transaction. An
    // explicit Dr marker always wins; a row whose only marker is Cr is a credit.
    const debit = amounts.find((a) => a.marker === "dr");
    const credit = amounts.find((a) => a.marker === "cr");
    let chosen: FoundAmount | undefined = debit;
    let marker: Candidate["marker"] = debit ? "dr" : null;
    if (!chosen && credit) {
      // A "Cr" (credit) marker means money coming IN — not an expense. Exception: some banks suffix the
      // RUNNING BALANCE with Cr ("450.00  12,000.00 Cr"); a Cr-marked amount that comes last, after an
      // unmarked amount, is that balance and the earlier amount is the transaction.
      const creditIsTrailingBalance = amounts[amounts.length - 1] === credit && amounts.some((a) => a.marker === null);
      if (!creditIsTrailingBalance) {
        skippedLines.push(line);
        continue;
      }
      marker = "cr-trailing";
    }
    if (!chosen) {
      const unmarked = amounts.filter((a) => a.marker === null);
      chosen = unmarked[0] ?? amounts[0];
    }
    const balanceAmount = amounts.length >= 2 && amounts[amounts.length - 1] !== chosen ? amounts[amounts.length - 1] : null;

    const amount = Math.abs(chosen.value);

    // Merchant description: whatever's left of the line once the dates (incl. a value-date column) and every
    // amount substring (transaction amount and any balance column) are removed.
    let merchantRaw = withoutDate.replace(ANY_DATE_TOKEN, " ");
    for (const a of amounts) merchantRaw = merchantRaw.replace(a.raw, " ");
    merchantRaw = merchantRaw.replace(/[,|]+/g, " ").replace(/\b(Dr|Cr)\b\.?/g, " ").replace(/\s{2,}/g, " ").trim();

    if (!merchantRaw || Number.isNaN(amount) || amount <= 0) {
      unparsedLines.push(line);
      continue;
    }

    candidates.push({ line, date: dateMatch.date, amount, balance: balanceAmount ? Math.abs(balanceAmount.value) : null, merchantRaw, marker, negative: chosen.value < 0 });
  }

  // Money IN vs money OUT for statements with separate Debit / Credit (Withdrawal / Deposit) columns. In extracted text the
  // columns collapse, so "120000.00 262529.50" looks like any debit row. The running balance settles it: walking the rows
  // in date order, a balance that RISES by the amount is a credit and one that FALLS by it is a debit. Statements listed
  // newest-first are walked in reverse. Where the balance cannot settle a row (no balance column, garbled OCR digits),
  // the narration decides ("SALARY", "REFUND", "INTEREST CREDITED", "NEFT CR"...). Explicit Dr/Cr markers always win.
  const ordered = candidates.length > 1 && candidates[0].date.getTime() > candidates[candidates.length - 1].date.getTime() ? [...candidates].reverse() : candidates;
  const isCredit = new Map<Candidate, boolean>();
  // Signed exports show debits as "-452.00": there, an unmarked POSITIVE amount is money in.
  const signedMode = candidates.some((c) => c.negative) && candidates.some((c) => !c.negative && c.marker === null);
  let prev = ordered === candidates ? openingBalance : null;
  for (const c of ordered) {
    let verdict: boolean | null = null;
    if (c.marker === "dr") verdict = false;
    else if (c.balance !== null && prev !== null) {
      if (Math.abs(prev + c.amount - c.balance) <= 0.05) verdict = true;
      else if (Math.abs(prev - c.amount - c.balance) <= 0.05) verdict = false;
    }
    if (verdict === null && signedMode && c.marker === null) verdict = !c.negative;
    if (verdict === null) verdict = CREDIT_NARRATION.test(c.line) && !NOT_CREDIT.test(c.line);
    isCredit.set(c, verdict);
    if (c.balance !== null) prev = c.balance;
  }

  const parsed: ParsedLine[] = [];
  for (const c of candidates) {
    if (isCredit.get(c)) skippedLines.push(c.line);
    else parsed.push({ rawLine: c.line, date: c.date, amount: c.amount, merchantRaw: c.merchantRaw });
  }

  return { parsed, unparsedLines, skippedLines };
}

// --- single-transaction documents: receipts, bills and UPI payment screenshots ------------------------------------------
const TOTAL_LABELS: RegExp[] = [
  /\b(grand total|total amount(?: paid| payable)?|net (?:amount|payable|total)|amount paid|bill amount|total payable|amount payable|total due)\b/i,
  /\btotal\b/i,
];
const NOT_TOTAL = /\b(sub[- ]?total|total (?:items?|qty|quantity|savings?|discount|tax|gst|withdrawals?|deposits?|debits?|credits?|amount due|due|outstanding|limit)|items? total)\b/i;
const PAYMENT_DONE = /\b(paid to|payment to|sent to|paid successfully|payment successful|transaction successful|money sent|you paid)\b/i;
const PAYMENT_IN = /\b(received from|money received|credited to your|you received|payment received)\b/i;

function merchantFromHeader(lines: string[]): string | null {
  for (const l of lines.slice(0, 6)) {
    const letters = (l.match(/[A-Za-z]/g) ?? []).length;
    if (letters < 3 || /\b(gstin|tax invoice|invoice|receipt|bill no|date|time|phone|ph:|tel|www\.|@|road|street|nagar|payment successful)\b/i.test(l)) continue;
    if ((l.match(/\d/g) ?? []).length > letters / 2) continue;
    return l.replace(/\s{2,}/g, " ").trim().slice(0, 80);
  }
  return null;
}

/** Reads a receipt, bill or UPI payment screenshot as ONE transaction, or returns null when it is not one. */
export function parseSingleTransaction(rawText: string): ParsedLine | null {
  const lines = rawText.split(/\r?\n/).map((l) => l.trim()).filter((l) => l.length > 0 && !PAGE_MARKER.test(l));
  if (lines.length === 0 || PAYMENT_IN.test(rawText)) return null;
  // A statement (or card statement) is never read as a single receipt, even when its rows could not be parsed.
  if (/\b(statement|account summary|minimum (?:amount )?due)\b/i.test(rawText) && lines.filter((l) => matchDate(l)).length > 2) return null;
  let date: Date | null = null;
  for (const l of lines) {
    const d = matchDate(l);
    if (d) { date = d.date; break; }
  }
  if (!date) return null;

  // UPI / wallet payment confirmation: "₹450" + "Paid to Swiggy".
  if (PAYMENT_DONE.test(rawText)) {
    const toLine = lines.findIndex((l) => /\b(paid to|payment to|sent to|to:)\b/i.test(l));
    let merchant = toLine >= 0 ? lines[toLine].replace(/^.*?\b(?:paid to|payment to|sent to|to:)\s*/i, "").trim() : "";
    if (!merchant && toLine >= 0 && lines[toLine + 1]) merchant = lines[toLine + 1];
    // OCR often reads the ₹ sign as "%", "&" or "F" ("%450"), so a line that is ONLY a symbol and a number counts too.
    const amountLine =
      lines.find((l) => /(?:₹|rs\.?|inr)\s*\d/i.test(l)) ??
      lines.find((l) => /^\s*[₹%&FZz]?\s*\d[\d,]*(?:\.\d{1,2})?\s*$/.test(l) && !/\d{7,}/.test(l.replace(/[,.]/g, "")) && !matchDate(l));
    const amount = amountLine ? findAmounts(amountLine)[0]?.value ?? Number(amountLine.replace(/[^\d.]/g, "")) : NaN;
    if (merchant && Number.isFinite(amount) && amount > 0) {
      return { rawLine: `Payment to ${merchant} ${amountLine?.trim()} on ${date.toDateString()}`, date, amount: Math.abs(amount), merchantRaw: merchant.slice(0, 80) };
    }
    return null;
  }

  // Receipt / bill: the TOTAL line, never a sub-total or a tax line.
  for (const label of TOTAL_LABELS) {
    const totalLine = [...lines].reverse().find((l) => label.test(l) && !NOT_TOTAL.test(l) && findAmounts(l.replace(ANY_DATE_TOKEN, " ")).length > 0);
    if (!totalLine) continue;
    const amounts = findAmounts(totalLine.replace(ANY_DATE_TOKEN, " "));
    const amount = Math.abs(amounts[amounts.length - 1].value);
    const merchant = merchantFromHeader(lines);
    if (!merchant || !(amount > 0)) return null;
    return { rawLine: `Receipt from ${merchant}: ${totalLine}`, date, amount, merchantRaw: merchant };
  }
  return null;
}

function matchDate(line: string): { date: Date; raw: string } | null {
  for (const { regex, parse } of DATE_PATTERNS) {
    const m = line.match(regex);
    if (m) {
      const date = parse(m);
      if (date && !Number.isNaN(date.getTime())) {
        return { date, raw: m[0] };
      }
    }
  }
  return null;
}
