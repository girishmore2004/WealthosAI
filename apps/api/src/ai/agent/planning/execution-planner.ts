import { randomUUID } from "crypto";
import { IntentResult, PlannedCall } from "../agent.types";
import { AGENT_MAX_TOOL_CALLS } from "../agent.constants";
import { decomposeScenarioPrompt } from "../../scenario-studio/compound/compound-scenario";
import { normalizeMessage } from "../intent/normalize";
import { assetFromText, priceFromText, yearsFromText } from "../analysis/affordability";
import { isTopCategoriesQuestion } from "../analysis/category-spending";

// Turns an intent into an ordered list of tool calls. This is plain code and it only ever reads the USER's message: the
// plan never depends on retrieved documents, tool output or memory, so none of those can steer which tools run. (Action
// arguments are filled in separately, from a schema-validated extraction, and then shown to the user for approval.)

const ANOMALY = /\b(anomal|unusual|odd|suspicious|outlier|forecast|predict|projection|risk|drift|trend)/i;
const HISTORY = /\b(history|over time|changed|change in|since (?:last|my)|how has|progress|compared? (?:to|with) (?:last|previous)|previous (?:month|snapshot))\b/i;
const WEALTH_PROJECTION = /\b(predict|project(?:ion)?|forecast|estimate|calculate|what will|how much will|where will)\b[^.?!]{0,50}\b(wealth|net ?worth|corpus|total (?:savings|money|assets)|be worth|my money)\b|\b(wealth|net ?worth|corpus)\b[^.?!]{0,40}\b(after|in|by|over)\s+(?:the next\s+)?\d{1,2}\s*(?:years?|yrs?)\b/i;
const POLICY_DETAILS = /\b(all|every|each)\b[^.?!]{0,25}\b(polic(?:y|ies)|insurances?)\b|\bmy\s+(?:all\s+)?(?:policies|insurances)\b[^.?!]{0,60}\b(detail\w*|about|explain|summar\w*|terms|features|benefits|everything|document\w*)\b|\b(detail\w*|explain|summar\w*|about)\b[^.?!]{0,40}\bmy\b[^.?!]{0,15}\b(?:policies|insurances)\b/i;
const PREMIUM_FREQ_CLAIM = /\b(premiums?|polic(?:y|ies)|insurance)\b[^.?!]{0,60}\b(per (?:year|month|annum)|yearly|monthly|annual(?:ly)?|quarterly)\b[^.?!]{0,60}\b(others?|rest|remaining|and)\b/i;
const PREPAY_VS_INVEST = /\bpre-?pay\w*\b[^.?!]{0,60}\b(or|vs\.?|versus|instead of|rather than|better than)\b[^.?!]{0,30}\binvest|\binvest\w*\b[^.?!]{0,60}\b(or|vs\.?|versus|instead of|rather than|better than)\b[^.?!]{0,30}\bpre-?pay/i;
const PREMIUM_DUE = /\b(upcoming|next|due|when|pending|schedule)\b[^.?!]{0,40}\b(premiums?|insurance (?:payments?|renewals?))\b|\bpremiums?\b[^.?!]{0,25}\b(due|upcoming|next|schedule|dates?|calendar|this month|coming)\b/i;
const LOAN_END = /\b(when|how long|how many (?:more )?(?:months|emis|years))\b[^.?!]{0,50}\b(loans?|emis?)\b|\bloans?\b[^.?!]{0,30}\b(finish|end(?:s|ing)?|over|close[sd]?|paid off|payoff|complete[sd]?|left|remaining|tenure)\b/i;
const RETURNS = /\b(portfolio|investments?|holdings?|mutual funds?|funds?)\b[^.?!]{0,30}\b(returns?|performance|performing|xirr|cagr|gains?|profit)\b|\b(returns?|xirr|cagr|gains?|profit)\b[^.?!]{0,25}\b(portfolio|investments?|holdings?|mutual funds?)\b/i;
// Spending on a category or merchant ("how much did I spend on food", "Swiggy spend last month", "kharcha on groceries").
const CATEGORY_SPEND = /\b(spend|spent|spending|expenses?|cost me|paid)\b[^.?!]{0,40}\b(?:on|for|at|in)\s+(?:my\s+|our\s+)?(?!(?:this|last|the|my|a|an|average|total|overall|everything|all)\b)[a-z]{3,}|\b(food|groceries|grocery|dining|eating out|restaurants?|swiggy|zomato|transport|travel|fuel|petrol|shopping|entertainment|subscriptions?|utilities|electricity|rent|medical|health|education)\b[^.?!]{0,30}\b(spend|spent|spending|expenses?|cost)\b/i;
const STATEMENT = /\b(statement|upload|import|ingest|ocr|parsed)\b/i;

// Financial domains a single message can ask about. A message naming several of them is a multi-domain request: the old
// planner handed it to the finance engine, whose router takes the FIRST matching intent, so a long list that happened to
// include "insurance" was answered with insurance alone.
const DOMAIN_WORDS: Record<string, RegExp> = {
  income: /\b(income|salary|earnings?)\b/i,
  expenses: /\b(expenses?|spending|spent)\b/i,
  transactions: /\btransactions?\b/i,
  savings: /\b(savings?|emergency fund)\b/i,
  investments: /\b(investments?|portfolio|holdings?)\b/i,
  sips: /\bsips?\b/i,
  loans: /\b(loans?|emis?|debts?)\b/i,
  insurance: /\b(insurance|polic(?:y|ies)|premiums?)\b/i,
  goals: /\bgoals?\b/i,
  recurring: /\b(recurring|subscriptions?|bills)\b/i,
};
const COMPREHENSIVE = /\b(360|complete|completely|thorough(?:ly)?|in (?:full )?detail|full|comprehensive|entire|overall|whole|end[- ]to[- ]end|everything|financial (?:audit|review|health(?: check)?|overview|picture|position))\b/i;
const SPENDING_INTEL = /\b(expenses? (?:i|we) (?:can|could|should) (?:cut|reduce|save|drop)|cut (?:my |down )?(?:costs|expenses|spending)|save money on|anomal\w*|unusual (?:spending|expenses?|transactions?)|unnecessary|avoidable|wasteful|overspend\w*|cash[- ]?flow problems?|spending (?:analysis|patterns?|habits)|opportunit\w* to (?:improve )?(?:save|savings)|where (?:is|does) my money go)/i;
const GENERAL_IMPROVEMENT = /\b(improvement plan|improve my (?:finances|financial)|prioriti[sz]ed|measurable targets?|financial (?:action )?plan|action plan|get my finances|fix my finances)\b/i;
const DOC_COMPARE = /\b(compare|reconcile|conflicts?|differences?|mismatch\w*|disagree\w*)\b[^.?!]{0,80}\b(documents?|uploaded|statements?|files?)\b/i;

// Routes added after reviewing real conversations (see intent-rules.ts for the matching intents).
const SIP_LIST = /^\s*(?:all|my|show|list|view|see)?\s*(?:all|my|the)?\s*(?:active|running|current)?\s*sips?\s*(?:list|details?|status|overview|summary)?\s*\??\s*$|\b(all|list|show|which|details? of|status of|overview of|summary of|view|see)\b[^.?!]{0,25}\bsips?\b|\bsips?\b[^.?!]{0,15}\b(list|details?|status|overview|summary|running|active)\b/i;
const PENDING_LIST = /\b(pending|waiting|need(?:s|ing)? (?:my |your )?(?:ok|approval|confirmation)|to-do|action cent(?:er|re))\b/i;
// Affordability wording (a plain "what if I buy a house" stays with Scenario Studio, which models it over time).
const BUY_WORDS = /\b(can i (?:buy|afford|purchase|get|take|own)|could i (?:buy|afford)|afford(?:able)?|how much (?:car|house|home|flat|property|bike|loan)|max(?:imum)?\b[^.?!]{0,25}\b(?:cost|price|budget|spend|amount|loan)|budget for|should i buy|ready to buy|which (?:car|house|flat|property))\b/i;

/** Arguments for the purchase tools, read from the user's own words. Only values actually written are passed. */
function purchaseArgs(q: string): { asset: string; price?: number; years?: number } {
  const asset = assetFromText(q) ?? "other";
  const price = priceFromText(q);
  const years = yearsFromText(q);
  return { asset, ...(price ? { price } : {}), ...(years ? { years } : {}) };
}

export const countDomains = (q: string): number => Object.values(DOMAIN_WORDS).filter((r) => r.test(q)).length;

const call = (tool: string, args: Record<string, unknown>, purpose: string, runIf?: PlannedCall["runIf"]): PlannedCall => ({ callId: randomUUID(), tool, args, purpose, ...(runIf ? { runIf } : {}) });

export function buildExecutionPlan(intent: IntentResult, message: string, opts: { attachmentCount?: number } = {}): PlannedCall[] {
  const q = normalizeMessage(message).slice(0, 500);
  let plan: PlannedCall[] = [];
  // Questions with a dedicated read-only answer, whichever of these intents the classifier picked (live testing: "upcoming
  // premiums" listed amounts with no dates; "when will my car loan finish" gave the loans total; "prepay or invest" asked
  // for a loan id; "portfolio return" had no return). The engine/coach stay as the fallback.
  if (["financial_analysis", "scenario_analysis", "planning"].includes(intent.intent)) {
    const fallback = [call("financial_engine_answer", { question: q }, "answer from live data", "previous_unhandled"), call("coach_advisor", { question: q }, "fallback when the engine hands off", "previous_unhandled")];
    if (WEALTH_PROJECTION.test(q) && !decomposeScenarioPrompt(q).compound) return [call("wealth_projection", { question: q }, "net worth projection with yearly salary growth, inflation and returns")];
    if (PREPAY_VS_INVEST.test(q)) return [call("prepay_vs_invest", { question: q }, "prepay a loan versus invest the same money")];
    if (PREMIUM_DUE.test(q) && countDomains(q) <= 2) return [call("premium_overview", {}, "next premium date and amount for every policy"), ...fallback].slice(0, AGENT_MAX_TOOL_CALLS);
    if (LOAN_END.test(q) && countDomains(q) <= 2) return [call("loan_overview", { question: q }, "months left and payoff date for the loans asked about"), ...fallback].slice(0, AGENT_MAX_TOOL_CALLS);
    if (RETURNS.test(q) && !COMPREHENSIVE.test(q) && countDomains(q) <= 2) return [call("portfolio_returns", {}, "total return, return % and XIRR"), ...fallback].slice(0, AGENT_MAX_TOOL_CALLS);
  }
  // "Tell me in detail about all my policies (from my policy documents)": records + quoted document terms, then the
  // document search for anything else. The records part answers even when the model is down.
  if (["document_question", "financial_analysis", "memory_recall", "simple_question"].includes(intent.intent) && PREMIUM_FREQ_CLAIM.test(q)) {
    // "Remember that Aditya Birla is per year and the others are per month": the agent used to repeat its last answer.
    return [call("policy_details", { question: q }, "re-read the policies with the frequencies the user stated")];
  }
  if (["document_question", "financial_analysis"].includes(intent.intent) && (opts.attachmentCount ?? 0) === 0 && POLICY_DETAILS.test(q) && !/\b(underinsured|under-insured|enough cover|gap)\b/i.test(q)) {
    const plan = [call("policy_details", { question: q }, "every policy with records and quoted document terms")];
    if (/\b(document\w*|pdf|policy wording|terms|clauses?|benefits|exclusions?)\b/i.test(q) || intent.intent === "document_question") plan.push(call("rag_search", { query: q }, "search the user's policy documents"));
    return plan;
  }
  switch (intent.intent) {
    case "financial_analysis":
      if (PENDING_LIST.test(q) && !COMPREHENSIVE.test(q)) {
        plan = [call("pending_confirmations", {}, "list Action Center items waiting for the user's OK")];
        break;
      }
      if (SIP_LIST.test(q) && countDomains(q) <= 2) {
        plan = [call("sip_overview", {}, "every SIP with amount, mode, status and next due date")];
        break;
      }
      if (COMPREHENSIVE.test(q) || countDomains(q) >= 4) {
        plan = [call("financial_audit", {}, "retrieve every financial domain in parallel and report per-domain status")];
        break;
      }
      if (SPENDING_INTEL.test(q)) {
        plan = [call("spending_intelligence", {}, "evidence-backed spending, anomaly and savings analysis")];
        if (HISTORY.test(q)) plan.push(call("financial_history", {}, "compare dated snapshots"));
        break;
      }
      // "How much on food / groceries / Swiggy", "top 3 categories": answered from the expense rows by category. The engine only
      // knows totals and used to answer a food question with the whole month's spending. If the category tool can't
      // match anything it hands off to the engine (and the engine to the coach), exactly as before.
      if (CATEGORY_SPEND.test(q) || isTopCategoriesQuestion(q)) {
        plan = [
          call("category_spending", { question: q }, "spending for the category, merchant or top categories asked about"),
          call("financial_engine_answer", { question: q }, "answer from live data", "previous_unhandled"),
          call("coach_advisor", { question: q }, "fallback when the engine hands off", "previous_unhandled"),
        ];
        break;
      }
      plan = [call("financial_engine_answer", { question: q }, "answer from live data")];
      // The engine deliberately hands off some questions (goals, tax, retirement, transactions); the coach answers those.
      plan.push(call("coach_advisor", { question: q }, "fallback when the engine hands off", "previous_unhandled"));
      if (ANOMALY.test(q)) plan.push(call("ml_insights", { focus: /forecast|predict|projection/i.test(q) ? "forecast" : /anomal|unusual|odd|suspicious|outlier/i.test(q) ? "anomalies" : "all" }, "statistical insight"));
      if (HISTORY.test(q)) plan.push(call("financial_history", {}, "compare dated snapshots"));
      break;
    case "document_question":
      if (DOC_COMPARE.test(q) || /\b(documents?|statements?|files?)\b[^.?!]{0,20}\b(match|agree with|tally with|line up with)\b[^.?!]{0,20}\b(records?|account|data|entries)\b/i.test(q)) {
        plan = [call("document_conflicts", {}, "list differences between account records and extracted document values")];
        break;
      }
      plan = [call("rag_search", { query: q }, "search the user's documents")];
      if (STATEMENT.test(q) || (opts.attachmentCount ?? 0) > 0) plan.push(call("statement_ingestion_status", {}, "processing status"));
      break;
    case "planning":
      if (assetFromText(q) && !GENERAL_IMPROVEMENT.test(q)) {
        const a = purchaseArgs(q);
        plan = [call("purchase_planner", { asset: a.asset, ...(a.price ? { todayCost: a.price } : {}), ...(a.years ? { years: a.years } : {}) }, "inflation- and return-aware plan for a big purchase")];
        break;
      }
      if (GENERAL_IMPROVEMENT.test(q)) {
        plan = [call("financial_improvement_plan", {}, "account-based prioritised recommendations (nothing is saved)")];
        break;
      }
      plan = [call("coach_advisor", { question: q }, "build the plan with the planning agents")];
      break;
    case "scenario_analysis":
      if (assetFromText(q) && (BUY_WORDS.test(q) || intent.reasons.includes("affordability of a big purchase")) && !decomposeScenarioPrompt(q).compound) {
        const a = purchaseArgs(q);
        plan = [call("affordability_check", { asset: a.asset, ...(a.price ? { price: a.price } : {}) }, "how much of this purchase the user's numbers support")];
        // "Plan my wealth ... can I buy a car" also wants the path to it.
        if (/\b(plan|roadmap|strategy|save)\b/i.test(q)) plan.push(call("purchase_planner", { asset: a.asset, ...(a.price ? { todayCost: a.price } : {}), ...(a.years ? { years: a.years } : {}) }, "savings plan for the purchase"));
        break;
      }
      // A smaller purchase with a price ("can I afford a ₹60,000 phone"): a cash check, not a 5-year emergency-expense what-if.
      if (BUY_WORDS.test(q) && priceFromText(q) && !assetFromText(q) && !decomposeScenarioPrompt(q).compound) {
        plan = [call("affordability_check", { asset: "other", price: priceFromText(q) }, "can this purchase be paid from savings and monthly surplus")];
        break;
      }
      plan = decomposeScenarioPrompt(q).compound
        ? [call("compound_scenario", { prompt: q }, "independent what-if for each scenario, a combined run and a long-term comparison")]
        : [call("scenario_simulation", { prompt: q }, "deterministic what-if")];
      break;
    case "memory_recall":
      if (HISTORY.test(q)) plan = [call("financial_history", {}, "compare dated snapshots")];
      break;
    case "action_request":
    case "simple_question":
    case "unsupported_action":
    case "clarification":
      break; // action calls are added after argument extraction; the rest need no tools
  }
  return plan.slice(0, AGENT_MAX_TOOL_CALLS);
}
