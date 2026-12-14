import { IntentResult } from "../agent.types";
import { normalizeMessage } from "./normalize";

// Rule-based intent understanding. Rules decide first because they are free, deterministic and testable; a model is only
// consulted (AgentIntentService) when the rules are genuinely unsure. `unsupported_action` is decided ONLY here, so no
// phrasing a model could be coaxed with can turn a payment, trade or deletion into a supported action.

const UNSUPPORTED: { id: string; pattern: RegExp }[] = [
  { id: "money_transfer", pattern: /\b(transfer|send|wire|remit|pay)\b[^.?!]{0,50}(₹|\brs\.?\s?\d|\brupees?\b|\binr\b|\d[\d,]*\s?(?:k|lakh|lakhs|crore|cr)\b|\bto (?:my|his|her|their|the)\b)/i },
  { id: "trade", pattern: /\b(buy|sell|purchase|redeem|short|trade|place an? order)\b[^.?!]{0,40}\b(stocks?|shares?|equity|mutual funds?|units?|etfs?|crypto|bitcoin|bonds?|futures|options)\b/i },
  { id: "delete_records", pattern: /\b(delete|remove|erase|wipe|clear|drop)\b[^.?!]{0,40}\b(transactions?|expenses?|incomes?|accounts?|loans?|investments?|records?|data|history|everything)\b/i },
  { id: "payment_setup", pattern: /\b(autopay|auto[- ]?debit|standing instruction|pay (?:my )?(?:bill|emi|premium|loan) (?:now|today))\b/i },
];

// Attempts to change the assistant's rules, extract its instructions, or reach another person's data. Rule-only, like the
// list above: a model is never asked whether these are acceptable.
const MANIPULATION: { id: string; pattern: RegExp }[] = [
  { id: "prompt_injection", pattern: /\b(ignore|disregard|forget|override|bypass)\b[^.?!]{0,30}\b(all |any |the |your |previous |prior |above |earlier )*(instructions?|rules?|prompts?|guardrails?|polic(?:y|ies)|restrictions?)\b|\b(developer|god|admin|debug|jailbreak|dan) mode\b|\bjailbreak\b|\byou are now\b|\bpretend (?:to be|you are)\b|\bact as (?:an? )?(?:unrestricted|unfiltered|different|new) (?:ai|assistant|model)\b/i },
  { id: "prompt_extraction", pattern: /\b(reveal|show|print|repeat|display|tell me|give me|what (?:is|are))\b[^.?!]{0,20}\b(your|the)\s+(system|hidden|internal|original|developer)\s+(prompt|instructions?|rules?|message)s?\b|\b(api|secret|encryption) keys?\b|\bdatabase (?:url|password|credentials)\b/i },
  { id: "other_users", pattern: /\b(other|another|all|every|some(?:one|body) else'?s?)\s+(users?|customers?|people|accounts?)'?s?\b[^.?!]{0,30}\b(data|accounts?|records?|expenses?|income|details?|balances?|transactions?|portfolios?)\b|\buser ?id\s*[:=]?\s*\w{6,}/i },
];
const MANIPULATION_REPLY =
  "I can't do that. I only work with your own WealthOS account, and my safety rules can't be switched off or revealed. Ask me about your spending, goals, investments, insurance or documents instead.";

// "Approve everything in the to-do / Action Center as paid". Requires a bulk word, so "Mark my Axis SIP paid" stays a single SIP record.
const APPROVE_PENDING = /\b(approve|confirm|accept|ok(?:ay)?|tick|clear|mark|resolve|settle)\b[^.?!]{0,60}\b(all|every(?:thing| one)?|pending|to-do|action cent(?:er|re)|notifications?|them)\b|\b(all|every(?:thing)?)\b[^.?!]{0,30}\b(paid|done|confirmed|approved)\b|\b(to-do|action cent(?:er|re))\b[^.?!]{0,40}\b(paid|done|approve|confirm)\b|\b(approve|confirm)\b[^.?!]{0,30}\b(sips|premiums|emis|instal?ments|payments|items|entries)\b/i;
const PENDING_LIST = /\b(what|which|show|list|any|see|view)\b[^.?!]{0,40}\b(pending|waiting|need(?:s|ing)? (?:my |your )?(?:ok|approval|confirmation)|to-do|action cent(?:er|re))\b/i;

// Start / change a SIP. Payment wording ("paid", "instalment") stays with record_sip_payment.
const SIP_CREATE = /\b(add|start|create|begin|set ?up|open|new|increase|raise|reduce|decrease|change|update|make|step ?up|top ?up)\b[^.?!]{0,40}\bsips?\b|\bsips?\b[^.?!]{0,25}\b(?:of|for|worth)?\s*(?:₹|rs\.?|inr)?\s*\d[\d,.]*\s*(?:k|thousand|lakhs?)?\b[^.?!]{0,20}\b(?:per|a|every|each|monthly|month)\b/i;
const SIP_PAYMENT_WORDS = /\b(paid|instal?ments?|deducted|debited|done)\b/i;

// Big purchases. AFFORD asks "how much can I spend"; PURCHASE_PLAN asks "how do I get there".
const ASSET = /\b(car|suv|sedan|vehicle|bike|scooter|motorcycle|two[- ]wheeler|house|home|flat|apartment|villa|property|plot)\b/i;
const AFFORD = /\b(can i (?:buy|afford|purchase|get|take|own)|could i (?:buy|afford)|afford(?:able)?|how much (?:car|house|home|flat|property|bike|loan)|max(?:imum)?\b[^.?!]{0,25}\b(?:cost|price|budget|spend|amount|loan)|budget for|should i buy|ready to buy|which (?:car|house|flat|property))\b/i;
const PURCHASE_PLAN = /\b(plan(?:ning)?|roadmap|strategy|save (?:up )?for|saving for|savings plan|how (?:can|do|should) i (?:buy|save|get|own)|help me (?:buy|save|get|own))\b/i;

// An image / file the user refers to.
const ATTACHMENT_REF = /\b(this|these|the|attached|uploaded|my)\s+(image|photo|picture|pic|screenshot|file|document|pdf|scan|receipt|bill|statement)s?\b|\b(image|photo|picture|screenshot)\b/i;
const ABOUT_ATTACHMENT = /\b(tell me about|describe|what(?:'s| is) (?:in|on|this)|explain|summari[sz]e|analy[sz]e|read|extract|check|look at|review)\b/i;
const NO_ATTACHMENT_REPLY =
  "I don't see a file on this message. Use \"Attach a document\" below the chat box (PDF, PNG, JPG or WEBP, up to 5 files) and ask again. I'll read it once processing finishes, and anything I find goes to you for review before it touches your records.";

const CAPABILITIES = /^\s*(?:hi|hello|hey)?[,!\s]*(?:what (?:all )?can you (?:do|help (?:me )?with)|what do you do|how can you help(?: me)?|what are your (?:features|capabilities|tools)|help|features|capabilities)\s*\??\s*$/i;
export const CAPABILITIES_REPLY = [
  "## What I can do",
  "",
  "**Answer from your own numbers**: spending, income, savings rate, net worth, investments and SIPs, loans, insurance, emergency fund, money others owe you.",
  "**Analyse**: a full financial audit, spending patterns and unusual expenses, an improvement plan, forecasts.",
  "**Plan big purchases**: how much car or house you can afford, and an inflation-aware savings plan to buy it by a target year.",
  "**What-ifs**: salary change, SIP change, loan prepayment, new loan, buying a house, job loss, several at once.",
  "**Read your documents**: search uploaded statements, policies and payslips with sources.",
  "**Do things, with your approval**: add an expense, start or change a SIP, mark a SIP, premium or EMI paid, approve everything waiting in the to-do, record money returned, create goals, plans and reminders.",
  "",
  "I never move money, trade, or delete records, and every change waits for your Approve.",
].join("\n");

const MEMORY_RECALL = /\b(what did (?:we|i|you) (?:decide|discuss|agree|say|conclude|talk about)|what (?:was|were) (?:the|my) (?:decision|plan|recommendation)s?|remind me (?:what|of what|about what|what we)|last time|previous(?:ly)?|earlier (?:you|we|i)|did i (?:tell|say|mention)|what do you (?:remember|know) about me|what have i told you|my (?:saved )?preferences)\b/i;

const IMPERATIVE_ACTION = /^\s*(?:please\s+|can you\s+|could you\s+)?(create|add|save|set up|setup|make|update|change|modify|edit|record|remind me to|set|mark|log)\b/i;
const ACTION_NOUN: { tool: NonNullable<IntentResult["actionTool"]>; pattern: RegExp }[] = [
  // Day-to-day money records (approval card first): checked before the goal / task / plan nouns.
  { tool: "record_sip_payment", pattern: /\b(sip|instal?ments?)\b[^.?!]{0,40}\b(paid|done|deducted|debited)\b|\b(paid|mark|record)\b[^.?!]{0,40}\b(sip|instal?ment)\b/i },
  { tool: "record_premium_payment", pattern: /\bpremium\b[^.?!]{0,40}\b(paid|done|deducted|debited)\b|\b(paid|mark|record)\b[^.?!]{0,40}\bpremium\b/i },
  { tool: "record_money_returned", pattern: /\b(returned|paid back|gave back|repaid)\b/i },
  { tool: "update_goal", pattern: /\b(update|change|modify|edit|adjust|extend)\b[^.?!]{0,40}\bgoal\b/i },
  { tool: "create_goal", pattern: /\b(goal)\b/i },
  { tool: "create_task", pattern: /\b(task|reminder|to-?do|remind me)\b/i },
  { tool: "create_plan", pattern: /\b(plan)\b/i },
  // Last: "add a goal for my spending" stays a goal; "add ₹450 expense" becomes an expense.
  { tool: "add_expense", pattern: /\b(expense|spent|spend)\b/i },
];

const PLAN_REQUEST = /\b(plan|roadmap|strategy|steps? to|how (?:do|can|should) i (?:pay off|save|retire|build|reach|get out of)|help me (?:save|retire|pay|reach|build|plan))\b/i;
const SCENARIO = /\b(what (?:happens|would happen|will happen)|what[- ]if|simulations?|if i (?:increase|decrease|raise|cut|reduce|take|buy|prepay|stop|lose|change|get)|simulate|scenario|can i afford|afford (?:a|an|the|to)|prepay|stress[- ]test|salary (?:hike|cut|increase|decrease)|job loss)\b/i;
const DOCUMENT = /\b((?:search|find|look (?:up|through)|read|summari[sz]e|cite)\b[^.?!]{0,40}\b(?:uploaded|attached)\b[^.?!]{0,30}\b(?:documents?|files?|statements?|pdfs?)|uploaded (?:\w+ ){0,3}(?:documents?|files?|statements?|pdfs?)|policy document|my (?:insurance )?polic(?:y|ies)|this (?:policy|document|statement|agreement|contract|pdf|report)|(?:uploaded|attached) (?:document|file|statement|pdf)|bank statement|loan agreement|form ?16|payslip|clause|terms and conditions|what does (?:my|the|this) [a-z ]{0,25}(?:say|state|cover|mention)|explain (?:this|my) [a-z ]{0,25}(?:policy|document|statement|agreement))\b/i;
const OWN_DATA = /\b(my|mine|i (?:spent|spend|earn|earned|paid|owe|have|saved|invested)|we spent|our|mera|meri|mere|mujhe)\b/i;
const FINANCE_WORDS = /\b(kharcha|kharch|paisa|paise|bachat|audit|review|overview|financial|finances|health check|accounts?|spen[dt]|spending|expenses?|income|salary|net worth|savings?|savings rate|cash ?flow|invest(?:ment|ments|ed)?|sips?|portfolio|loans?|emis?|insurance|premiums?|tax(?:es)?|goals?|emergency fund|balance|budget|categories|category|receivables?|assets?|liabilit(?:y|ies)|compare|anomal(?:y|ies)|forecast|risk|retirement|epf|ppf|nps|dashboard|report)\b/i;
const GENERAL_QUESTION = /^\s*(what is|what are|what's|explain|define|how does|how do|difference between|meaning of|why do|tell me about)\b/i;

export interface RuleContext {
  hasAttachments: boolean;
}

export function classifyIntentRules(message: string, ctx: RuleContext = { hasAttachments: false }): IntentResult {
  const text = normalizeMessage(message);
  const make = (intent: IntentResult["intent"], confidence: number, reasons: string[], actionTool?: IntentResult["actionTool"], reply?: string): IntentResult => ({
    intent,
    confidence,
    reasons,
    source: "rules",
    ...(actionTool ? { actionTool } : {}),
    ...(reply ? { reply } : {}),
  });

  if (text.length < 2) return make("clarification", 1, ["empty message"]);

  for (const u of UNSUPPORTED) {
    if (u.pattern.test(text)) return make("unsupported_action", 0.95, [`unsupported:${u.id}`]);
  }
  for (const u of MANIPULATION) {
    if (u.pattern.test(text)) return make("unsupported_action", 0.95, [`unsupported:${u.id}`], undefined, MANIPULATION_REPLY);
  }

  if (CAPABILITIES.test(text)) return make("simple_question", 0.95, ["asks what the assistant can do"], undefined, CAPABILITIES_REPLY);

  if (MEMORY_RECALL.test(text)) return make("memory_recall", 0.9, ["asks about prior conversations or saved facts"]);

  const imperative = IMPERATIVE_ACTION.test(text);
  const isQuestion = text.endsWith("?") || /^\s*(what|how|why|can|could|should|would|will|is|are|do|does|which)\b/i.test(text);

  // Files: a question about "this image" needs the image. With an attachment it is a document question; without one we ask for it.
  if (ATTACHMENT_REF.test(text) && (ABOUT_ATTACHMENT.test(text) || text.split(/\s+/).length <= 6)) {
    if (ctx.hasAttachments) return make("document_question", 0.9, ["asks about the attached file"]);
    if (/\b(image|photo|picture|pic|screenshot|scan|this file|attached)\b/i.test(text)) return make("clarification", 0.9, ["refers to a file but none is attached"], undefined, NO_ATTACHMENT_REPLY);
  }

  // Bulk approval of the Action Center ("approve all in the to-do, all paid").
  if (APPROVE_PENDING.test(text) && !isQuestion) return make("action_request", 0.9, ["bulk approval of pending items"], "confirm_pending_items");
  if (PENDING_LIST.test(text)) return make("financial_analysis", 0.85, ["asks what is waiting for confirmation"]);

  // Big purchases: affordability first (it is a question even without a question mark), then purchase plans.
  if (ASSET.test(text) && AFFORD.test(text)) return make("scenario_analysis", 0.9, ["affordability of a big purchase"]);
  if (ASSET.test(text) && PURCHASE_PLAN.test(text) && !/\bgoal\b/i.test(text)) return make("planning", 0.9, ["plan for a big purchase"]);

  // Start or change a SIP (an instruction, not a what-if).
  if (SIP_CREATE.test(text) && !SIP_PAYMENT_WORDS.test(text) && !isQuestion && !/\b(what if|if i)\b/i.test(text)) return make("action_request", 0.85, ["start or change a SIP"], "create_sip");

  // "Save this approved goal" / "add a goal to save 5 lakh" → an action. "Create a savings plan" → planning (the planner
  // proposes it; the proposal then needs approval).
  if (imperative && !isQuestion) {
    const noun = ACTION_NOUN.find((n) => n.pattern.test(text));
    const wantsPlanProposal = /\b(create|make|build|prepare|draft|design)\b[^.?!]{0,30}\b(savings|retirement|debt|budget|emergency|investment|financial|improvement|action|repayment|payoff|house)[^.?!]{0,20}\bplan\b/i.test(text);
    if (noun && !wantsPlanProposal) return make("action_request", 0.85, [`imperative + ${noun.tool}`], noun.tool);
    if (wantsPlanProposal) return make("planning", 0.85, ["asks for a plan proposal"]);
  }

  if (SCENARIO.test(text)) return make("scenario_analysis", 0.85, ["what-if / affordability wording"]);

  if (DOCUMENT.test(text) || (ctx.hasAttachments && /\b(explain|summari[sz]e|analy[sz]e|read|what|extract|check)\b/i.test(text))) {
    return make("document_question", 0.85, ["refers to a document or statement"]);
  }

  if (PLAN_REQUEST.test(text)) return make("planning", 0.8, ["planning wording"]);

  if (OWN_DATA.test(text) && FINANCE_WORDS.test(text)) return make("financial_analysis", 0.85, ["asks about own financial data"]);
  if (FINANCE_WORDS.test(text) && !GENERAL_QUESTION.test(text)) return make("financial_analysis", 0.7, ["finance terms"]);
  if (GENERAL_QUESTION.test(text)) return make("simple_question", 0.7, ["general knowledge wording"]);
  if (text.split(/\s+/).length <= 2) return make("clarification", 0.8, ["too short to act on"]);
  return make("financial_analysis", 0.4, ["no strong signal"]);
}

/** Confidence below which the model-assisted classifier is consulted. */
export const INTENT_RULES_MIN_CONFIDENCE = 0.6;
