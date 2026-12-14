import { Injectable, Logger } from "@nestjs/common";
import { z } from "zod";
import { AiGatewayService } from "../../gateway/ai-gateway.service";
import { AiResult } from "../../gateway/ai-gateway.types";
import { AiGroundingException, AiUnavailableException, AiValidationException } from "../../exceptions/ai.exceptions";
import { RerankedChunk } from "../retrieval/reranking.service";
import { RAG_STAGE_TIMEOUTS_MS } from "../rag.constants";
import { withStageTimeout } from "../stage-timeout";

const synthesisSchema = z.object({
  hasEvidence: z
    .boolean()
    .describe("False if the provided sources do not actually contain enough to answer the question."),
  answer: z
    .string()
    .describe(
      "The answer as compact Markdown (a direct answer, then a **Key details** bullet list), grounded only in the provided numbered sources. Empty string if hasEvidence is false.",
    ),
  citedIndices: z.array(z.number().int().min(0)).describe("Indices (from the numbered source list) actually used to compose the answer."),
});

export interface SynthesisResult {
  hasEvidence: boolean;
  answer: string;
  citedChunkIds: string[];
  confidence: number;
  /** 0-1, or null when grounding couldn't be scored (e.g. an AiUnavailable fallback
   * before any model response existed to score). See GroundingService. Distinct from
   * `confidence`, which is the model's own self-report — this is the gateway's
   * independent, deterministic check of whether the answer's own numbers actually
   * appear in the retrieved chunks it was given. */
  groundingScore: number | null;
  hallucinationRisk: "unmeasured" | "low" | "medium" | "high";
}

/** How the `answer` text must be laid out, appended to every synthesis request. The web page renders exactly
 * this small Markdown subset (plain sentences, **bold** labels, "- " bullets, [n] source markers).
 * Deliberately no numbered lists or tables: a list number would be read by the grounding check as a figure
 * the sources do not contain. */
export const ANSWER_FORMAT_INSTRUCTIONS = [
  "Format the \"answer\" as compact Markdown:",
  "- Start with the direct answer in one or two plain sentences (no heading, no label).",
  "- Then a blank line, a line containing only **Key details**, and one \"- \" bullet per fact, written as \"**Label:** value, with its date or period [n]\" where n is the source index. Group related items, for example one bullet per policy or per account.",
  "- If the question asks for something the sources do not contain, add a blank line, a line containing only **Not in your documents**, and one \"- \" bullet naming each missing item.",
  "- One bullet per policy, account or document, not per passage. Passages whose source header carries the same document title belong to the same document: merge them into a single bullet instead of listing that document twice.",
  "- Name a person as the policyholder, insured, member or account holder only when a source labels them that way (for example \"Insured Name\", \"Policyholder\", \"Proposer\"). A \"Name\" field printed next to an intermediary, agent, broker, branch, collection or payment detail is the person who sold or collected the policy, not its holder: call them the agent, or leave the name out. If the sources do not say whose policy it is, label the bullet with the document title and plan name instead.",
  "- Use only \"- \" bullets: no numbered lists, tables, \"#\" headings or emojis. Never state the same fact twice. Keep it to about ten bullets at most.",
  "- Every figure you write must still appear verbatim in the sources.",
  "- Partial answers: when the sources state something that bears on the question but not the specific detail asked for (for example a policy that says it has exclusions and lists a declared pre-existing condition, but gives no waiting period), set hasEvidence to true, state what the sources DO say with its [n] marker, and put each detail they lack under **Not in your documents**. Set hasEvidence to false only when no source says anything about the question's subject.",
  "- A policy schedule or cover letter is not the full policy wording. When the question is about clauses, waiting periods, exclusions or limits and the sources look like only a schedule, certificate, invoice or letter, say under **Not in your documents** that the full policy wording (terms and conditions) is not among the sources.",
  "- Take each value only from the label that names it. A number printed in the same row or table as other labels (a bonus, discount, installment, stamp duty or count) is not the sum insured, premium or amount you were asked about; if you cannot tell which label a number belongs to, leave it out or say so instead of guessing.",
  "- Dates and periods: use the document's own period (for example \"Period of Insurance\", \"From ... To\", \"Policy period\", \"Valid from/till\"). Never use a date from a print-order, stamp or regulatory notice as a policy date.",
  "- A passage that starts with \"[Page N]\" comes from page N of that document; passages of the same document are one document. When a document and a record (FINANCIAL_FACT, SNAPSHOT) give different values for the same thing, show both, each labelled by where it comes from, and say they differ.",
  "- You are shown passages only, never the user's full portfolio records. Do not say that the user's records agree, match or are consistent with a document unless a FINANCIAL_FACT or SNAPSHOT source in the list states the value being compared. When the question asks whether the records agree and no such source is present, say under **Not in your documents** that the comparison with the user's records is shown separately, and do not give a verdict.",
  "- Give a policy number, member id or similar identifier exactly as a source prints it next to its label. Never invent or complete one, and never describe a value shown as \"[redacted-...]\" as if you could read it: list it under **Not in your documents** instead.",
  "- Cover every distinct policy or document in the sources that bears on the question, including one that says \"No PED Declared\" or a similar negative: that is an answer, not a gap.",
].join("\n");

const NO_EVIDENCE_ANSWER =
  "I couldn't find anything in your documents, reports, coach history, or alerts that answers this — rather than guess, I'm telling you there's no evidence for it.";

// Distinct from NO_EVIDENCE_ANSWER on purpose: this path is only reached once `chunks`
// is already non-empty (real, retrieved evidence exists) — telling the user "nothing
// was found" here would be a straightforwardly false statement. This message instead
// reflects the true state: evidence exists, but the model call that turns it into
// plain-language prose is temporarily unavailable.
const AI_UNAVAILABLE_ANSWER =
  "I found information that looks relevant to your question, but the AI service that composes a plain-language answer from it is temporarily unavailable. See the source citations below in the meantime.";

// Distinct again from both messages above: the model DID answer, and the answer WAS
// schema-valid, but it introduced a figure the gateway's grounding check couldn't
// find anywhere in the retrieved evidence even after one corrective retry — i.e. a
// probable numeric hallucination. Serving that answer anyway would be exactly the
// failure mode this whole pipeline exists to prevent, so this degrades the same way
// AI_UNAVAILABLE_ANSWER does: real evidence is still surfaced via citations, just
// without AI-composed prose vouching for numbers that didn't check out.
const GROUNDING_FAILED_ANSWER =
  "I found information that looks relevant to your question, but the AI-composed answer introduced figures I couldn't verify against your actual data, so I'm not showing it. See the source citations below instead.";

@Injectable()
export class AnswerSynthesisService {
  private readonly logger = new Logger(AnswerSynthesisService.name);

  constructor(private gateway: AiGatewayService) {}

  /** `chunks` must already be the final, reranked set (Layer 4's output) — this class
   * does not re-filter or re-order them, it only decides whether to trust them enough
   * to answer at all and, if so, composes the answer strictly from what's given
   * (Layer 5). Numeric grounding: every call passes `groundingContext` (built from
   * each chunk's own text AND its *parent* text — "contextual chunk expansion" applied
   * specifically here, so a number that's technically in the source but fell just
   * outside the precise matched window still counts as grounded)
   * and `rejectOnLowGrounding: true`, so the gateway itself rejects-and-retries an
   * answer that introduces figures not present anywhere in the retrieved evidence,
   * throwing AiGroundingException if a corrective retry still doesn't fix it — see
   * GROUNDING_FAILED_ANSWER below for that degrade path. */
  async synthesize(userId: string, query: string, chunks: RerankedChunk[]): Promise<SynthesisResult> {
    if (chunks.length === 0) {
      return { hasEvidence: false, answer: NO_EVIDENCE_ANSWER, citedChunkIds: [], confidence: 1, groundingScore: null, hallucinationRisk: "unmeasured" };
    }

    const sourceList = chunks
      .map((c, i) => `[${i}] (${c.sourceType}${sourceTitle(c)}, ${formatDate(c.sourceCreatedAt)}) ${c.text}`)
      .join("\n\n");

    // The format instructions sit right after the question, before the sources: if the gateway has to trim an
    // over-long input to its token budget it removes text from the MIDDLE (TokenBudgetService.trimToBudget), so
    // it is the sources that lose text, never the question or the instructions at the head.
    const input = `Question: ${query}\n\n${ANSWER_FORMAT_INSTRUCTIONS}\n\nNumbered sources (answer ONLY using these, cite which you used):\n\n${sourceList}`;
    const groundingContext = buildGroundingContext(chunks);

    let result: AiResult<z.infer<typeof synthesisSchema>>;
    try {
      result = await withStageTimeout(
        (signal) =>
          this.gateway.extract(input, synthesisSchema, {
            feature: "rag.synthesis",
            promptName: "rag.synthesis",
            userId,
            cacheable: false,
            // The sources are the user's own uploaded documents: keep a labelled policy number readable.
            keepPolicyNumbers: true,
            // Room for a full answer over several long documents (see AiCallOptions.maxOutputTokens).
            maxOutputTokens: 4096,
            groundingContext,
            rejectOnLowGrounding: true,
            // Score only the prose the user will read. The structured result also carries
            // `citedIndices` (e.g. [0,1,2]); scoring the serialized object made those
            // citation indices look like invented figures and triggered spurious
            // "figures not present in the given facts: 0,1,2" corrective retries.
            groundingText: (r: z.infer<typeof synthesisSchema>) => r.answer,
            // The stage budget cancels the call (and its grounding retry) instead of leaving it running.
            signal,
          }),
        RAG_STAGE_TIMEOUTS_MS.synthesis,
        "Answer synthesis",
      );
    } catch (err) {
      // Synthesis is the ONE gateway call in the RAG pipeline (query rewrite,
      // reranking, synthesis) that previously had no fallback — an AiUnavailableException
      // (Groq down/timeout) or AiValidationException (model never produced schema-valid
      // JSON after retries) propagated straight past RagService and RagController
      // uncaught, surfacing as a raw 503/502 to the user and throwing away the
      // retrieval + reranking work already done for this request. Every other AI call
      // in this app degrades gracefully on these two exception types (see
      // QueryRewriteService.plan(), RerankingService.rerank(),
      // CategorySuggestionService.suggest(), etc.) — this brings synthesis in line with
      // that same, otherwise-consistent pattern. AiGroundingException (thrown only
      // because this call opted into `rejectOnLowGrounding: true` above) degrades the
      // same way, via GROUNDING_FAILED_ANSWER instead of AI_UNAVAILABLE_ANSWER, since
      // the failure mode is different (the model answered, the answer just didn't
      // check out numerically). Anything else (a genuine bug) still propagates rather
      // than being silently masked.
      if (err instanceof AiGroundingException) {
        // Deliberately no err.message: it lists the unverified figures themselves, which are
        // financial values and must not reach the logs.
        this.logger.warn(`Answer synthesis failed grounding verification for a query with ${chunks.length} retrieved chunk(s)`);
        return {
          hasEvidence: true,
          answer: GROUNDING_FAILED_ANSWER,
          citedChunkIds: chunks.map((c) => c.id),
          confidence: 0,
          groundingScore: 0,
          hallucinationRisk: "high",
        };
      }
      if (err instanceof AiUnavailableException || err instanceof AiValidationException) {
        this.logger.warn(`Answer synthesis unavailable for a query with ${chunks.length} retrieved chunk(s): ${err.name}`);
        return {
          hasEvidence: true,
          // Not just "see the citations": quote what each document actually says, so the user still gets an answer.
          answer: extractiveAnswer(chunks) ?? AI_UNAVAILABLE_ANSWER,
          // We can't know which chunks the model would have cited, but real evidence
          // was retrieved — surface all of it rather than an empty citation list, so
          // the caller/UI can still show the user what was found.
          citedChunkIds: chunks.map((c) => c.id),
          confidence: 0,
          groundingScore: null,
          hallucinationRisk: "unmeasured",
        };
      }
      throw err;
    }

    if (!result.data.hasEvidence) {
      // Counts only (never text or figures): when search finds passages but the model rejects them all, this
      // line is the only trace of how many passages it was shown and from which kinds of source.
      this.logger.warn(`Answer synthesis: the model found no answer in ${chunks.length} source(s) (${describeSourceTypes(chunks)})`);
      return {
        hasEvidence: false,
        answer: NO_EVIDENCE_ANSWER,
        citedChunkIds: [],
        confidence: result.confidence,
        groundingScore: result.groundingScore,
        hallucinationRisk: result.hallucinationRisk,
      };
    }

    const citedChunkIds = result.data.citedIndices
      .filter((i) => i >= 0 && i < chunks.length)
      .map((i) => chunks[i].id);

    return {
      hasEvidence: true,
      answer: result.data.answer,
      // If the model claimed evidence but cited nothing, that's an inconsistent
      // response — don't let an uncited answer through as if it were grounded; treat
      // it as having cited everything it was given instead, since it did produce an
      // answer from exactly this source list and provenance should never be silently
      // empty for an answer that claims to be grounded.
      citedChunkIds: citedChunkIds.length > 0 ? citedChunkIds : chunks.map((c) => c.id),
      confidence: result.confidence,
      groundingScore: result.groundingScore,
      hallucinationRisk: result.hallucinationRisk,
    };
  }
}

/** Broader than `sourceList` above on purpose: for every chunk the model was shown, this includes BOTH the
 * chunk's own text and its *parent* text (the larger section it was extracted from at index time, see
 * ChunkerService), so a figure that is genuinely in the source document but fell just outside the precise
 * ~180-word window that won the similarity search still counts as grounded.
 *
 * Deduplicated by the TEXT itself, never by source. It used to keep only the first chunk's parent per
 * (sourceType, sourceId). PDFs are chunked per page ("[Page N]"), so a multi-page policy contributed just one
 * page to the grounding context while the model was shown (and cited) passages from several pages. Every figure
 * taken from any other page then looked invented, the answer was rejected twice ("10 unverified figure(s)")
 * and the user got no answer at all. Chunks that share one parent still add that parent only once. */
function buildGroundingContext(chunks: RerankedChunk[]): string {
  const seen = new Set<string>();
  const parts: string[] = [];
  const add = (text: string | null | undefined) => {
    const value = text?.trim();
    if (!value || seen.has(value)) return;
    seen.add(value);
    parts.push(value);
  };
  for (const chunk of chunks) {
    add(chunk.text);
    add(chunk.parentText);
  }
  return parts.join("\n\n");
}

/** "DOCUMENT x6, FINANCIAL_FACT x2" — how many passages of each source type the model was given. */
function describeSourceTypes(chunks: RerankedChunk[]): string {
  const counts = new Map<string, number>();
  for (const c of chunks) counts.set(c.sourceType, (counts.get(c.sourceType) ?? 0) + 1);
  return [...counts.entries()].map(([type, n]) => `${type} x${n}`).join(", ");
}

/** " — Title" for the source header when the chunk carries a display title (document name, policy name,
 * report month), so the model can attribute each figure to the right record. */
/** Used when the model can't compose an answer: the most relevant passages, grouped by document, quoted as they
 * are (no figure is rewritten), with identical passages shown once. Null when there is nothing worth quoting. */
export function extractiveAnswer(chunks: RerankedChunk[], perSource = 2, maxSources = 5): string | null {
  const bySource = new Map<string, string[]>();
  const seen = new Set<string>();
  for (const c of chunks) {
    const title = (typeof c.metadata?.title === "string" && c.metadata.title.trim()) || c.sourceType;
    const text = c.text.replace(/\[Page \d+\]\s*/g, "").replace(/\s+/g, " ").trim();
    const key = text.slice(0, 120).toLowerCase();
    if (text.length < 40 || seen.has(key)) continue;
    seen.add(key);
    const list = bySource.get(title) ?? [];
    if (list.length >= perSource) continue;
    list.push(text.length > 320 ? `${text.slice(0, 320).replace(/\s+\S*$/, "")}…` : text);
    bySource.set(title, list);
  }
  if (bySource.size === 0) return null;
  const blocks = [...bySource.entries()].slice(0, maxSources).map(([title, lines]) => [`**${title}**`, ...lines.map((l) => `• "${l}"`)].join("\n"));
  return ["The AI summary is temporarily unavailable, so here is what your documents say (quoted as written):", "", ...blocks].join("\n\n");
}

function sourceTitle(chunk: RerankedChunk): string {
  const title = chunk.metadata?.title;
  return typeof title === "string" && title.trim() ? ` — ${title.trim().slice(0, 80)}` : "";
}

function formatDate(date: Date): string {
  return date.toISOString().slice(0, 10);
}
