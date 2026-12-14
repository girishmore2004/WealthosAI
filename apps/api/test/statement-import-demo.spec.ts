import * as fs from "fs";
import * as path from "path";
import { parseStatementText, parseSingleTransaction } from "../src/ai/copilot-ingestion/parsing/statement-parser";
import { PdfCorruptError, PdfPasswordProtectedError, extractPdfTextPages } from "../src/documents/adapters/pdf-rasterize.util";

// END-TO-END CHECK of statement import on DEMO files only (fictional "WealthOS Demo Bank"; no user data).
//   • PDFs are read with the REAL PDF reader (pdfjs text layer -> rows), exactly as uploads are, then parsed.
//   • Photos / screenshots / scanned PDFs are represented by their recorded Tesseract 5 output (CI cannot download OCR
//     language data reliably), then parsed.
//   • More formats (CSV, tab-separated, newest-first, minus-sign debits, bills, order receipts, UPI) as text.
// Every case is scored against an answer key: each expected expense must be found with the right date and amount, and
// nothing else may be imported (salary, refunds, interest, balances, totals, policy figures).
const DIR = path.join(__dirname, "fixtures/demo-statements");
const KEY: Record<string, { kind: string; debits: { date: string; amount: number }[] }> = JSON.parse(fs.readFileSync(path.join(DIR, "answer_key.json"), "utf8"));
const ymd = (d: Date) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
const asSet = (rows: { date: Date; amount: number }[]) => rows.map((p) => `${ymd(p.date)} ${p.amount}`).sort();
const want = (file: string) => KEY[file].debits.map((d) => `${d.date} ${d.amount}`).sort();

describe("demo statements: real PDF reader + parser", () => {
  const pdfs = Object.keys(KEY).filter((f) => f.endsWith(".pdf") && ["digital-pdf", "not-statement"].includes(KEY[f].kind));

  it.each(pdfs)("%s: finds every expense and imports nothing else", async (file) => {
    const { pages } = await extractPdfTextPages(fs.readFileSync(path.join(DIR, file)));
    const text = pages.map((p) => `--- Page ${p.pageNumber} ---\n${p.text}`).join("\n\n");
    expect(asSet(parseStatementText(text).parsed)).toEqual(want(file));
  });

  it("rejects a password-protected PDF with a clear error", async () => {
    await expect(extractPdfTextPages(fs.readFileSync(path.join(DIR, "06_password_protected.pdf")))).rejects.toBeInstanceOf(PdfPasswordProtectedError);
  });

  it("rejects a corrupt PDF with a clear error", async () => {
    await expect(extractPdfTextPages(fs.readFileSync(path.join(DIR, "07_corrupt.pdf")))).rejects.toBeInstanceOf(PdfCorruptError);
  });
});

describe("demo photos, screenshots and scans: recorded OCR output + parser", () => {
  const ocrFiles = fs.readdirSync(DIR).filter((f) => f.startsWith("ocr_"));
  it.each(ocrFiles)("%s", (ocrFile) => {
    const file = ocrFile.replace(/^ocr_/, "").replace(/\.txt$/, "");
    const text = fs.readFileSync(path.join(DIR, ocrFile), "utf8");
    expect(asSet(parseStatementText(text).parsed)).toEqual(want(file));
  });
});

describe("more statement formats (text)", () => {
  const CASES: { name: string; text: string; want: string[] }[] = JSON.parse(fs.readFileSync(path.join(DIR, "text_cases.json"), "utf8"));
  it.each(CASES.map((c) => [c.name, c] as const))("%s", (_name, c) => {
    expect(asSet(parseStatementText(c.text).parsed)).toEqual([...c.want].sort());
  });
});

describe("money in is never imported as an expense", () => {
  it("uses the running balance to tell deposits from withdrawals when the columns collapse", () => {
    const text = ["01/12/2026 OPENING BALANCE 1,00,000.00", "02/12/2026 ACME PAYROLL 50,000.00 1,50,000.00", "03/12/2026 GROCERY STORE 2,000.00 1,48,000.00"].join("\n");
    expect(asSet(parseStatementText(text).parsed)).toEqual(["2026-12-03 2000"]);
  });
  it("falls back to the narration when there is no balance to check", () => {
    const r = parseStatementText(["05/12/2026 SALARY CREDIT ACME 85,000.00", "06/12/2026 CASHBACK AMAZON 50.00", "07/12/2026 CREDIT CARD BILL PAYMENT 12,000.00"].join("\n"));
    expect(asSet(r.parsed)).toEqual(["2026-12-07 12000"]);
  });
  it("skips label rows on policy and card documents", () => {
    expect(parseStatementText("Policy Start Date: 18/03/2025 Premium: ₹16,500.00 yearly\nPayment Due Date: 20/01/2027 Total Amount Due: ₹12,066.00").parsed).toEqual([]);
  });
});

describe("receipts and payment screenshots (one transaction)", () => {
  it("takes the TOTAL, not the sub-total or a tax line", () => {
    const p = parseSingleTransaction("THE DEMO CAFE\nDate: 14/12/2026\nSub Total 640.00\nCGST 2.5% 16.00\nSGST 2.5% 16.00\nTOTAL Rs. 672.00");
    expect(p && [ymd(p.date), p.amount, p.merchantRaw]).toEqual(["2026-12-14", 672, "THE DEMO CAFE"]);
  });
  it("reads a UPI payment even when OCR turns ₹ into %", () => {
    const p = parseSingleTransaction("Payment Successful\n%450\nPaid to Swiggy\n14 Dec 2026, 1:32 pm\nUPI transaction ID\n434512345678");
    expect(p && [ymd(p.date), p.amount, p.merchantRaw]).toEqual(["2026-12-14", 450, "Swiggy"]);
  });
  it("never turns money received into an expense", () => {
    expect(parseSingleTransaction("Payment Received\n₹1,500\nReceived from Rahul Sharma\n12 Dec 2026")).toBeNull();
  });
  it("needs a date: no date means no transaction (nothing is invented)", () => {
    expect(parseSingleTransaction("THE DEMO CAFE\nTOTAL Rs. 672.00")).toBeNull();
  });
});
