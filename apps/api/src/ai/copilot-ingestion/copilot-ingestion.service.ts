import { Injectable } from "@nestjs/common";
import { PrismaService } from "../../prisma/prisma.service";
import { ExpensesService } from "../../expenses/expenses.service";
import { FeatureExtractionService, ExpenseTransactionPoint } from "../ml-insights/features/feature-extraction.service";
import { parseStatementText, ParsedLine, linesWorthAiFallback } from "./parsing/statement-parser";
import { StatementUnderstandingService } from "./parsing/statement-understanding.service";
import { StatementOcrAdapter } from "./parsing/statement-ocr.adapter";
import { OcrQualityEstimationService } from "./parsing/ocr-quality-estimation.service";
import { normalizeMerchantText } from "./merchant/merchant-normalization";
import { CategorySuggestion, CategorySuggestionService } from "./merchant/category-suggestion.service";
import { DuplicateDetectionService, ExistingExpenseForDupeCheck } from "./detection/duplicate-detection.service";
import { RecurringDetectionService, SubscriptionCandidate } from "./detection/recurring-detection.service";
import { AnomalyFlaggingService } from "./detection/anomaly-flagging.service";
import { SuggestionScoringService } from "./scoring/suggestion-scoring.service";
import { INVESTMENT_MERCHANT_KEYWORDS } from "./copilot-ingestion.constants";
import { ALREADY_RECORDED_PREFIX, ReconciliationService, TransactionKind } from "./reconciliation/reconciliation.service";
import { scrubPii } from "./privacy/pii-scrub.util";
import { SuggestionSource } from "./scoring/category-ranking.model";
import { PaymentMethod } from "@wealthos/db";

const MAX_RAW_TEXT_EXCERPT_CHARS = 4000;
// Bounds how many lines a single ingest() call will run the (per-line) AI category
// suggestion call for — protects Groq quota/latency on a very large pasted statement.
// A statement longer than this is expected to be split into smaller imports.
const MAX_LINES_PER_BATCH = 200;

const DATE_LIKE = /\b\d{1,2}[-/.]\d{1,2}[-/.]\d{2,4}\b|\b\d{4}[-/]\d{1,2}[-/]\d{1,2}\b|\b\d{1,2}[\s/-](?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)[a-z]*[\s/,-]+\d{2,4}\b/i;
/** Lines that look like transaction rows (they carry a date); at least 1 so a ratio is always defined when text exists. */
function transactionLikeLines(text: string): number {
  const lines = text.split(/\r?\n/).filter((l) => l.trim().length > 0);
  if (lines.length === 0) return 0;
  return Math.max(1, lines.filter((l) => DATE_LIKE.test(l)).length);
}

/** Determines which of the deterministic parser's leftover lines are actually sent to
 * the AI statement-understanding fallback (`StatementUnderstandingService`).
 *
 * MAX_LINES_PER_BATCH must be a real pre-call guardrail on AI cost/latency exposure —
 * not just a post-hoc truncation of the final result. A statement where most lines
 * fail the deterministic parser (e.g. an unusual export format) would otherwise send
 * its entire, potentially far-larger-than-200-line unparsed set to a single AI
 * `extract` call before any cap was applied — exactly the unbounded-cost scenario
 * MAX_LINES_PER_BATCH exists to prevent. Lines beyond the remaining capacity are
 * simply never offered to the model — they surface to the user as unparsed, the same
 * outcome as an AI call that fails on them, just without paying for the call. */
/** How many review items are built at the same time (each may make one AI category call). */
export const REVIEW_ITEM_CONCURRENCY = 4;

/** Runs `fn` over `items` with at most `limit` running at once and returns the results in the original order. */
export async function mapInOrder<T, R>(items: T[], limit: number, fn: (item: T, index: number) => Promise<R>): Promise<R[]> {
  const results = new Array<R>(items.length);
  let next = 0;
  const workers = Array.from({ length: Math.max(1, Math.min(limit, items.length)) }, async () => {
    while (next < items.length) {
      const i = next++;
      results[i] = await fn(items[i], i);
    }
  });
  await Promise.all(workers);
  return results;
}

export function capLinesForAiFallback(
  deterministicallyParsedCount: number,
  unparsedLines: string[],
  maxLinesPerBatch: number,
): { linesForAiFallback: string[]; overflowLines: string[] } {
  const remainingCapacity = Math.max(0, maxLinesPerBatch - deterministicallyParsedCount);
  return {
    linesForAiFallback: unparsedLines.slice(0, remainingCapacity),
    overflowLines: unparsedLines.slice(remainingCapacity),
  };
}

export interface IngestReviewItemData {
  rawLine: string;
  parsedDate: Date;
  parsedAmount: number;
  merchantRaw: string;
  merchantNormalized: string;
  suggestedCategoryId: string | null;
  suggestedCategoryName: string | null;
  categorySuggestionConfidence: number;
  suggestionSource: SuggestionSource;
  merchantMemorySampleSize: number;
  isDuplicateCandidate: boolean;
  duplicateOfExpenseId: string | null;
  duplicateConfidence: number;
  isRecurringCandidate: boolean;
  recurringMatchMerchant: string | null;
  isAnomalyCandidate: boolean;
  anomalyZScore: number | null;
  transactionKind: TransactionKind;
  reconciliationNote: string | null;
  matchedRecordId: string | null;
  missingFields: string[];
  overallConfidence: number;
  rationale: string;
  needsActiveLearningReview: boolean;
}

@Injectable()
export class CopilotIngestionService {
  constructor(
    private prisma: PrismaService,
    private expenses: ExpensesService,
    private features: FeatureExtractionService,
    private understanding: StatementUnderstandingService,
    private ocrAdapter: StatementOcrAdapter,
    private ocrQuality: OcrQualityEstimationService,
    private categorySuggestion: CategorySuggestionService,
    private duplicateDetection: DuplicateDetectionService,
    private recurringDetection: RecurringDetectionService,
    private anomalyFlagging: AnomalyFlaggingService,
    private reconciliation: ReconciliationService,
    private scoring: SuggestionScoringService,
  ) {}

  async ingest(userId: string, sourceLabel: string, rawText: string, defaultPaymentMethod: PaymentMethod) {
    return this.ingestParsedText(userId, sourceLabel, rawText, defaultPaymentMethod, "TEXT", null, null);
  }

  /** Statement-image ingestion: runs the raw image through a self-contained Tesseract
   * pass (StatementOcrAdapter — see that file for why it doesn't reuse the Documents
   * module's OCR adapter), estimates how trustworthy the extraction was
   * (OcrQualityEstimationService), then feeds the OCR'd text through the exact same
   * deterministic-parse → AI-fallback → suggestion pipeline as a pasted-text import.
   * The OCR path never bypasses deterministic parsing/validation — an OCR'd line still
   * has to match the same statement-line shape as a pasted one to be deterministically
   * parsed; garbled OCR output simply falls through to "unparsed," the same as garbled
   * pasted text would. */
  async ingestFromOcr(userId: string, sourceLabel: string, fileBuffer: Buffer, mimeType: string, defaultPaymentMethod: PaymentMethod) {
    const ocrResult = await this.ocrAdapter.process(fileBuffer, mimeType);
    const { parsed: deterministicallyParsed, skippedLines } = parseStatementText(ocrResult.text);
    const totalOcrLines = transactionLikeLines(ocrResult.text);

    const quality = this.ocrQuality.estimate({
      engineConfidence: ocrResult.engineConfidence,
      totalLines: totalOcrLines,
      deterministicallyParsedLines: Math.min(totalOcrLines, deterministicallyParsed.length + (skippedLines?.length ?? 0)),
    });

    return this.ingestParsedText(userId, sourceLabel, ocrResult.text, defaultPaymentMethod, "OCR_IMAGE", quality.extractionConfidence, null);
  }

  // NEW (audit item #6): the actual Document <-> Copilot Ingestion bridge. Called by
  // DocumentOcrHandler after a Document categorized BANK_STATEMENT successfully
  // completes OCR — closes the audit-flagged gap that "the two pipelines are
  // architecturally parallel, not integrated." Deliberately does NOT re-run OCR (the
  // Documents module's TesseractOcrAdapter already extracted the text) — this method
  // starts from that already-extracted text and engineConfidence, and reuses the
  // exact same deterministic-parse → AI-fallback → suggestion pipeline every other
  // ingestion path shares. Result is a normal, staged IngestionBatch — nothing is
  // auto-approved into an Expense; a human still reviews it via the existing
  // IngestionReviewService flow, per the master preservation rules ("never auto-create
  // financial records from uncertain OCR").
  async ingestFromDocumentText(
    userId: string,
    sourceLabel: string,
    ocrText: string,
    engineConfidence: number | undefined,
    defaultPaymentMethod: PaymentMethod,
    sourceDocumentId: string,
  ) {
    // Retry safety: the document.ocr job is retried by the queue (3 attempts). If an earlier attempt already
    // created this document's batch and a LATER step of the job failed, a retry must not stage the same
    // statement a second time (duplicate review items would double-count when approved).
    const existing = await this.prisma.client.ingestionBatch.findFirst({
      where: { userId, sourceDocumentId },
      orderBy: { createdAt: "desc" },
      include: { items: true },
    });
    if (existing) return existing;

    const { parsed: deterministicallyParsed, skippedLines } = parseStatementText(ocrText);
    // Quality is judged on the rows that look like transactions (they carry a date), not on headers, addresses and
    // footers: a perfectly read digital PDF scored "71%" because of its letterhead. Rows understood and deliberately
    // skipped (salary, balances) count as read correctly.
    const totalLines = transactionLikeLines(ocrText);

    const quality = this.ocrQuality.estimate({
      // TesseractOcrAdapter always reports a real engineConfidence; MockOcrAdapter
      // (test/CI only — see ocr-adapter.factory.ts) doesn't. 0.5 is a neutral,
      // honestly-labeled "unknown" stand-in for that one specific case — never used
      // against real OCR output in production, where the adapter is Tesseract.
      engineConfidence: engineConfidence ?? 0.5,
      totalLines,
      deterministicallyParsedLines: Math.min(totalLines, deterministicallyParsed.length + (skippedLines?.length ?? 0)),
    });

    return this.ingestParsedText(
      userId,
      sourceLabel,
      ocrText,
      defaultPaymentMethod,
      "DOCUMENT_OCR",
      quality.extractionConfidence,
      sourceDocumentId,
    );
  }

  private async ingestParsedText(
    userId: string,
    sourceLabel: string,
    rawText: string,
    defaultPaymentMethod: PaymentMethod,
    ingestionSource: "TEXT" | "OCR_IMAGE" | "DOCUMENT_OCR",
    ocrExtractionConfidence: number | null,
    sourceDocumentId: string | null,
  ) {
    // Re-importing the exact same statement text (a double click, or the same file uploaded twice) would stage
    // every line again. An identical, still-unreviewed batch from the last 24 hours is returned instead.
    const excerpt = scrubPii(rawText.slice(0, MAX_RAW_TEXT_EXCERPT_CHARS));
    const totalLinesInInput = rawText.split(/\r?\n/).filter((l) => l.trim().length > 0).length;
    const recentSame = await this.prisma.client.ingestionBatch.findFirst({
      where: {
        userId,
        rawTextExcerpt: excerpt,
        totalLines: totalLinesInInput,
        createdAt: { gte: new Date(Date.now() - 24 * 60 * 60 * 1000) },
        items: { some: { status: "PENDING" } },
      },
      orderBy: { createdAt: "desc" },
      include: { items: true },
    });
    if (recentSame) return recentSame;

    const { parsed: deterministicallyParsed, unparsedLines } = parseStatementText(rawText);

    // Cap how many leftover lines are actually offered to the AI fallback BEFORE
    // calling it — see capLinesForAiFallback() for why this must happen pre-call.
    const { linesForAiFallback } = capLinesForAiFallback(deterministicallyParsed.length, linesWorthAiFallback(unparsedLines), MAX_LINES_PER_BATCH);

    const aiRecovered = await this.understanding.parseLeftoverLines(userId, linesForAiFallback);
    // Lines that were never offered to the AI fallback (because remaining capacity
    // was already exhausted) are still part of unparsedLines and not of aiRecovered,
    // so this subtraction correctly counts them as unparsed — same as before.
    const stillUnparsedCount = unparsedLines.length - aiRecovered.length;

    const allParsed = [...deterministicallyParsed, ...aiRecovered].slice(0, MAX_LINES_PER_BATCH);

    const [categories, existingExpenses, subscriptions, allTransactionPoints] = await Promise.all([
      this.expenses.listCategories(userId),
      this.expenses.list(userId) as unknown as Promise<{ id: string; merchant: string | null; amount: unknown; spentAt: Date }[]>,
      this.expenses.detectSubscriptions(userId) as unknown as Promise<SubscriptionCandidate[]>,
      this.features.transactionPoints(userId),
    ]);

    const existingForDupeCheck: ExistingExpenseForDupeCheck[] = existingExpenses.map((e) => ({
      id: e.id,
      merchant: e.merchant,
      amount: Number(e.amount),
      spentAt: e.spentAt,
    }));

    const items: IngestReviewItemData[] = [];
    // Savings/investment categories (e.g. "SIP Investment", "Emergency Fund") can never be used for an expense, so they are
    // never suggested: suggesting one left the item impossible to approve.
    const spendable = (categories as { id: string; name: string; type?: string }[]).filter((c) => c.type !== "SAVINGS");
    // Speed: review items used to be built one after another, each waiting on its own AI category call, so a
    // 12-line statement took 12 round-trips. They are now built a few at a time (order is kept), and lines with the
    // same merchant share one category lookup. Each item is built exactly as before.
    const suggestionCache = new Map<string, ReturnType<CategorySuggestionService["suggest"]>>();
    const suggestOnce = (merchantNormalized: string) => {
      let pending = suggestionCache.get(merchantNormalized);
      if (!pending) {
        pending = this.categorySuggestion.suggest(userId, merchantNormalized, spendable);
        suggestionCache.set(merchantNormalized, pending);
      }
      return pending;
    };
    items.push(
      ...(await mapInOrder(allParsed, REVIEW_ITEM_CONCURRENCY, (line) =>
        this.buildReviewItem(userId, line, spendable, existingForDupeCheck, subscriptions, allTransactionPoints, defaultPaymentMethod, ocrExtractionConfidence, suggestOnce),
      )),
    );

    const batch = await this.prisma.client.ingestionBatch.create({
      data: {
        userId,
        sourceLabel,
        ingestionSource,
        ocrExtractionConfidence,
        // Raw text is scrubbed of obvious PII shapes before being persisted for audit
        // purposes — see privacy/pii-scrub.util.ts for why this is a separate,
        // narrower pass than the redaction the AI Gateway already applies to anything
        // actually sent to a model.
        rawTextExcerpt: excerpt,
        totalLines: totalLinesInInput,
        parsedCount: allParsed.length,
        unparsedCount: stillUnparsedCount,
        sourceDocumentId,
        items: {
          create: items.map((item) => ({
            userId,
            rawLine: scrubPii(item.rawLine),
            parsedDate: item.parsedDate,
            parsedAmount: item.parsedAmount,
            merchantRaw: scrubPii(item.merchantRaw),
            merchantNormalized: item.merchantNormalized,
            suggestedCategoryId: item.suggestedCategoryId,
            suggestedCategoryName: item.suggestedCategoryName,
            categorySuggestionConfidence: item.categorySuggestionConfidence,
            suggestionSource: item.suggestionSource,
            merchantMemorySampleSize: item.merchantMemorySampleSize,
            isDuplicateCandidate: item.isDuplicateCandidate,
            duplicateOfExpenseId: item.duplicateOfExpenseId,
            duplicateConfidence: item.duplicateConfidence,
            isRecurringCandidate: item.isRecurringCandidate,
            recurringMatchMerchant: item.recurringMatchMerchant,
            isAnomalyCandidate: item.isAnomalyCandidate,
            anomalyZScore: item.anomalyZScore,
            transactionKind: item.transactionKind,
            reconciliationNote: item.reconciliationNote,
            matchedRecordId: item.matchedRecordId,
            missingFields: item.missingFields,
            overallConfidence: item.overallConfidence,
            rationale: item.rationale,
            needsActiveLearningReview: item.needsActiveLearningReview,
          })),
        },
      },
      include: { items: true },
    });

    return batch;
  }

  private async buildReviewItem(
    userId: string,
    line: ParsedLine,
    categories: { id: string; name: string }[],
    existingForDupeCheck: ExistingExpenseForDupeCheck[],
    subscriptions: SubscriptionCandidate[],
    allTransactionPoints: ExpenseTransactionPoint[],
    defaultPaymentMethod: PaymentMethod,
    ocrExtractionConfidence: number | null,
    suggest?: (merchantNormalized: string) => Promise<CategorySuggestion>,
  ): Promise<IngestReviewItemData> {
    const merchantNormalized = normalizeMerchantText(line.merchantRaw);

    // SIP/investment lines and ATM withdrawals never keep a spending-category suggestion (see below), so no AI call is
    // spent on them: each one cost several seconds of the import.
    const noCategoryNeeded = INVESTMENT_MERCHANT_KEYWORDS.test(merchantNormalized) || /\b(atm|cash)\s*(wdl|withdrawal|withdraw|wd)\b|\batm\b/i.test(line.merchantRaw);
    const [categorySuggestion, duplicateResult, reconciliationResult] = await Promise.all([
      noCategoryNeeded
        ? Promise.resolve<CategorySuggestion>({ categoryId: null, categoryName: null, confidence: 0, source: "none", memorySampleSize: 0 })
        : suggest
          ? suggest(merchantNormalized)
          : this.categorySuggestion.suggest(userId, merchantNormalized, categories),
      Promise.resolve(this.duplicateDetection.check(line, existingForDupeCheck)),
      this.reconciliation.classifyLine(userId, { merchantNormalized, amount: line.amount, date: line.date }),
    ]);

    const recurringResult = this.recurringDetection.check(line, subscriptions);

    const anomalyResult = categorySuggestion.categoryId
      ? this.anomalyFlagging.check(
          { amount: line.amount },
          categorySuggestion.categoryId,
          allTransactionPoints.filter((t) => t.categoryId === categorySuggestion.categoryId),
        )
      : { isAnomalyCandidate: false, anomalyZScore: null };

    // Payment method can't be reliably determined from typical statement/OCR text
    // per-line — it's always defaulted from the batch-level input and always
    // disclosed as a missing/assumed field rather than silently guessed.
    const missingFields = ["paymentMethod (defaulted, not detected)"];
    if (!categorySuggestion.categoryId) missingFields.push("category (no confident suggestion)");

    const hasReconciliationMismatch =
      reconciliationResult.transactionKind !== "EXPENSE" &&
      (reconciliationResult.matchedRecordId === null || (reconciliationResult.reconciliationNote?.includes("but the recorded EMI") ?? false));

    const score = this.scoring.score({
      categorySuggestionConfidence: categorySuggestion.confidence,
      isDuplicateCandidate: duplicateResult.isDuplicateCandidate,
      duplicateConfidence: duplicateResult.duplicateConfidence,
      isRecurringCandidate: recurringResult.isRecurringCandidate,
      isAnomalyCandidate: anomalyResult.isAnomalyCandidate,
      missingFields,
      merchantMemorySampleSize: categorySuggestion.memorySampleSize,
      ocrExtractionConfidence: ocrExtractionConfidence ?? undefined,
      hasReconciliationMismatch,
    });

    // Lines that are not ordinary spending get a plain-language note on the review card (rationale is shown there), and an
    // investment contribution gets NO category suggestion, so it is not approved as an expense by accident (that would
    // count the money twice once the SIP instalment is also recorded under Investments).
    const notes: string[] = [];
    const isInvestment = reconciliationResult.transactionKind === "INVESTMENT_CONTRIBUTION";
    // Already in the app (SIP posted by autopay, EMI marked paid, premium posted): say so first and suggest no category,
    // so it is skipped rather than approved a second time.
    const alreadyRecorded = reconciliationResult.reconciliationNote?.startsWith(ALREADY_RECORDED_PREFIX) ?? false;
    if (alreadyRecorded) notes.push(reconciliationResult.reconciliationNote!);
    else if (isInvestment && reconciliationResult.matchedRecordId && reconciliationResult.reconciliationNote && !reconciliationResult.reconciliationNote.startsWith("Matches an existing")) notes.push(reconciliationResult.reconciliationNote);
    else if (isInvestment) notes.push("This looks like a SIP / investment contribution, not spending. Reject it here and mark the instalment paid under Investments (or in the Action Center), so it is not counted twice.");
    else if (reconciliationResult.transactionKind === "LOAN_EMI") notes.push(reconciliationResult.reconciliationNote ?? "This looks like a loan EMI. EMIs are tracked under Loans; approve it here only if you also want it in your spending.");
    const isCashWithdrawal = /\b(atm|cash)\s*(wdl|withdrawal|withdraw|wd)\b|\batm\b/i.test(line.merchantRaw);
    // A cash withdrawal is not a spending category by itself: suggest the user's own "Cash" category if they have one,
    // otherwise nothing (the live demo got "Utilities" at 11% and, before that, "Emergency Fund").
    const cashCategory = isCashWithdrawal ? categories.find((c) => /\bcash\b/i.test(c.name)) ?? null : null;
    if (isCashWithdrawal) notes.push("Cash withdrawal: approving records it as spending now. Skip it if you log cash purchases separately, so they are not counted twice.");
    const rationale = notes.length ? `${notes.join(" ")} (${score.rationale})` : score.rationale;

    return {
      rawLine: line.rawLine,
      parsedDate: line.date,
      parsedAmount: line.amount,
      merchantRaw: line.merchantRaw,
      merchantNormalized,
      suggestedCategoryId: isInvestment || alreadyRecorded ? null : isCashWithdrawal ? cashCategory?.id ?? null : categorySuggestion.categoryId,
      suggestedCategoryName: isInvestment || alreadyRecorded ? null : isCashWithdrawal ? cashCategory?.name ?? null : categorySuggestion.categoryName,
      categorySuggestionConfidence: categorySuggestion.confidence,
      suggestionSource: categorySuggestion.source,
      merchantMemorySampleSize: categorySuggestion.memorySampleSize,
      isDuplicateCandidate: duplicateResult.isDuplicateCandidate,
      duplicateOfExpenseId: duplicateResult.duplicateOfExpenseId,
      duplicateConfidence: duplicateResult.duplicateConfidence,
      isRecurringCandidate: recurringResult.isRecurringCandidate,
      recurringMatchMerchant: recurringResult.recurringMatchMerchant,
      isAnomalyCandidate: anomalyResult.isAnomalyCandidate,
      anomalyZScore: anomalyResult.anomalyZScore,
      transactionKind: reconciliationResult.transactionKind,
      reconciliationNote: reconciliationResult.reconciliationNote,
      matchedRecordId: reconciliationResult.matchedRecordId ?? null,
      missingFields,
      overallConfidence: score.overallConfidence,
      rationale,
      needsActiveLearningReview: score.needsActiveLearningReview,
    };
  }

  async listBatches(userId: string, take = 20) {
    return this.prisma.client.ingestionBatch.findMany({
      where: { userId },
      orderBy: { createdAt: "desc" },
      take,
      include: { _count: { select: { items: true } } },
    });
  }

  async getBatch(userId: string, batchId: string) {
    const batch = await this.prisma.client.ingestionBatch.findUnique({ where: { id: batchId }, include: { items: true } });
    if (!batch || batch.userId !== userId) return null;
    return batch;
  }

  /** On-demand batch-level reconciliation report — see ReconciliationService for why
   * this is computed live rather than cached on the batch row. */
  async getReconciliationReport(userId: string, batchId: string) {
    const batch = await this.getBatch(userId, batchId);
    if (!batch) return null;
    return this.reconciliation.reconcileBatch(
      userId,
      batch.items.map((i) => ({
        rawLine: i.rawLine,
        merchantNormalized: i.merchantNormalized,
        parsedAmount: Number(i.parsedAmount),
        parsedDate: i.parsedDate,
        status: i.status,
      })),
    );
  }
}
