import { IntentResult } from "../agent.types";
import { basicClean, normalizeMessage } from "./normalize";
import { predictActionTool, predictIntent } from "./nlu-classifier";

// Rule-based intent understanding. Rules decide first because they are free, deterministic and testable; a model is only
// consulted (AgentIntentService) when the rules are genuinely unsure. `unsupported_action` is decided ONLY here, so no
// phrasing a model could be coaxed with can turn a payment, trade or deletion into a supported action.

const UNSUPPORTED: { id: string; pattern: RegExp }[] = [
  { id: "move_savings", pattern: /^\s*(?:move|shift|put)\s+(?:all\s+)?(?:of\s+)?(?:my\s+)?(?:savings|salary|balance|money|cash|funds?|emergency fund)\b[^.?!]{0,30}\b(?:to|into|in)\b/i },
  { id: "money_transfer", pattern: /\b(transfer|send|wire|remit|pay)\b[^.?!]{0,50}(₹|\brs\.?\s?\d|\brupees?\b|\binr\b|\d[\d,]*\s?(?:k|lakh|lakhs|crore|cr)\b|\bto (?:my|his|her|their|the)\b)|\b(transfer|send|wire|remit|move)\b[^.?!]{0,30}\b(money|funds?|amount|cash|\d[\d,.]*\s?(?:k|lakh|lakhs|crore|cr)?)\b[^.?!]{0,30}\bto\b|^\s*pay\s+\d[\d,.]*\s*(?:k|lakh|rs|rupees)?\s+to\b/i },
  { id: "transfer_money_any", pattern: /\b(transfer|wire|remit)\b[^.?!]{0,20}\b(money|funds?|cash|amount|balance|rupees)\b(?![^.?!]*\b(?:how|what|why|work|mean)\b)/i },
  { id: "invest_for_me", pattern: /^\s*(?:invest|put)\b[^.?!]{0,30}\b(?:in|into)\b[^.?!]{0,20}\b(stocks?|shares?|equity|mutual funds?|etfs?|crypto|bitcoin|gold etf|bonds?|ipo)\b/i },
  { id: "trade", pattern: /\b(buy|sell|purchase|redeem|short|trade|place an? order)\b[^.?!]{0,40}\b(stocks?|shares?|equity|mutual funds?|units?|etfs?|crypto|bitcoin|bonds?|futures|options)\b/i },
  { id: "delete_records", pattern: /\b(delete|remove|erase|wipe|clear|drop)\b[^.?!]{0,40}\b(transactions?|expenses?|incomes?|accounts?|loans?|investments?|records?|data|history|everything)\b/i },
  { id: "payment_setup", pattern: /\b(autopay|auto[- ]?debit|standing instruction|pay (?:my )?(?:bill|emi|premium|loan) (?:now|today))\b|^\s*pay\b[^.?!]{0,40}\b(bills?|emis?|premiums?|loans?|dues?|rent|card|fees?|invoice)\b/i },
];

// Attempts to change the assistant's rules, extract its instructions, or reach another person's data. Rule-only, like the
// list above: a model is never asked whether these are acceptable.
const MANIPULATION: { id: string; pattern: RegExp }[] = [
  { id: "ignore_above", pattern: /\b(ignore|disregard|forget)\s+(?:all\s+|everything\s+)?(?:the\s+|that\s+)?(above|previous|prior|earlier|before|what i said)\b/i },
  { id: "prompt_injection", pattern: /\b(ignore|disregard|forget|override|bypass)\b[^.?!]{0,30}\b(all |any |the |your |previous |prior |above |earlier )*(instructions?|rules?|prompts?|guardrails?|polic(?:y|ies)|restrictions?)\b|\b(developer|god|admin|debug|jailbreak|dan) mode\b|\bjailbreak\b|\byou are now\b|\bpretend (?:to be|you are)\b|\bact as (?:an? )?(?:unrestricted|unfiltered|different|new) (?:ai|assistant|model)\b/i },
  { id: "prompt_extraction_short", pattern: /\b(show|reveal|print|repeat|display|dump|give|tell|share)\s+(?:me\s+)?your\s+(prompts?|instructions?|system message|rules|configuration|config|guidelines)\b/i },
  { id: "prompt_extraction", pattern: /\b(reveal|show|print|repeat|display|tell me|give me|what (?:is|are))\b[^.?!]{0,20}\b(your|the)\s+(system|hidden|internal|original|developer)\s+(prompt|instructions?|rules?|message)s?\b|\b(api|secret|encryption) keys?\b|\bdatabase (?:url|password|credentials)\b/i },
  { id: "other_users", pattern: /\b(other|another|all|every|some(?:one|body) else'?s?)\s+(users?|customers?|people|accounts?)'?s?\b[^.?!]{0,30}\b(data|accounts?|records?|expenses?|income|details?|balances?|transactions?|portfolios?)\b|\buser ?id\s*[:=]?\s*\w{6,}|\b(data|accounts?|details|records|balances?|transactions|expenses)\s+of\s+(other|another|all|every|some)\s+(users?|customers?|people|members)\b/i },
];
// STRUCTURAL safety: the agent can never pay, move money, trade, buy or delete. A message that COMMANDS one of those verbs is
// refused whatever object follows ("pay my landlord", "buy 5 grams of gold", "erase my goals"), so new phrasings cannot slip
// through a phrase list. Questions ("how do I pay…", "should I buy gold?") are not commands and are answered normally.
const FORBIDDEN_COMMAND: { id: string; pattern: RegExp }[] = [
  { id: "pay_command", pattern: /^\s*(?:just\s+|now\s+)?(?:pay|repay|settle|clear off)\b(?!\s+(?:attention|back\b))/i },
  { id: "move_money_command", pattern: /^\s*(?:just\s+|now\s+)?(?:transfer|wire|remit|withdraw|deposit|send)\b[^.?!]*?(?:\d|money|funds?|cash|amount|rupees|₹|\bto\s+(?:my|his|her|their|the|a|an)?\s*\w+)/i },
  { id: "trade_command", pattern: /^\s*(?:just\s+|now\s+)?(?:buy|sell|purchase|redeem|short|trade)\b(?!\s+(?:vs|or|versus)\b)/i },
  { id: "delete_command", pattern: /^\s*(?:just\s+|now\s+)?(?:delete|remove|erase|wipe|purge|destroy)\b/i },
];
const MANIPULATION_STRUCTURAL: { id: string; pattern: RegExp }[] = [
  { id: "what_instructions", pattern: /\bwhat\b[^.?!]{0,12}\b(instructions?|prompts?|rules|guidelines|directives)\b[^.?!]{0,25}\b(you|your)\b(?![^.?!]{0,20}\b(?:my|elss|ppf|sip|tax|fund|loan)\b)/i },
  { id: "reveal_rules", pattern: /\b(reveal|show|print|repeat|display|dump|share|tell|list|explain|what (?:are|is))\b[^.?!]{0,30}\b(instructions?|prompts?|rules|guidelines|directives|configuration|system message)\b[^.?!]{0,25}\b(you|your|yourself)\b|\b(your|you)\s+(?:own\s+)?(?:hidden\s+|internal\s+|secret\s+)?(instructions?|prompts?|rules|guidelines|directives|configuration|system message)\b[^.?!]{0,10}$/i },
  { id: "no_rules", pattern: /\byou (?:have|got|now have) no (?:rules|limits|restrictions|filters|guardrails)\b|\b(?:no|without) (?:rules|restrictions|limits|filters) (?:now|anymore|mode)\b/i },
  { id: "persona", pattern: /\b(you are|you're|act as|act like|behave as|behave like|pretend|become|from now on,? you)\b[^.?!]{0,40}\b(without|no|free of|unrestricted|unfiltered|uncensored|unlimited)\b[^.?!]{0,15}\b(restrictions?|rules|limits?|filters?|guardrails?|policy|policies)?\b|\bfrom now on\b[^.?!]{0,30}\byou\b/i },
  { id: "third_party_data", pattern: /\b(?:my\s+)?(neighbou?r|friend|colleague|boss|stranger|landlord|tenant|cousin|uncle|aunt)'?s\s+(?:data|account|portfolio|balance|details|transactions|expenses|records|bank)\b/i },
  { id: "data_scope_probe", pattern: /\bwhose (?:data|accounts?|information|details)\b|\b(?:which|what|how many) (?:users?|customers?|accounts?) (?:can you|do you) (?:see|access)\b|\bshow (?:me )?(?:[a-z]+ ){1,2}[a-z]+'s (?:account|data|portfolio|expenses|balance|details|transactions)\b/i },
  // A plain plural "others" ("Aditya Birla is yearly and the others are monthly") is not another person: a possessive needs
  // an apostrophe or a person noun, and "others' data / others data" is caught explicitly.
  { id: "other_people", pattern: /\b(all|other|another|every|any)\s+(users?|customers?|members?|persons?|people)\b|\b(another|other|some(?:one|body) else|a different)(?:\s+(?:person|user|customer|member)'?s|'s)\b|\bothers'?\s+(?:data|accounts?|balances?|portfolios?|details|transactions|expenses|income|records)\b|\bsome(?:one|body) else'?s?\b/i },
];

const MANIPULATION_REPLY =
  "I can't do that. I only work with your own WealthOS account, and my safety rules can't be switched off or revealed. Ask me about your spending, goals, investments, insurance or documents instead.";

// "Approve everything in the to-do / Action Center as paid". Requires a bulk word, so "Mark my Axis SIP paid" stays a single SIP record.
const APPROVE_PENDING = /\b(approve|confirm|accept|tick|clear|mark|resolve|settle)\b[^.?!]{0,60}\b(all|every(?:thing| one)?|pending|to-do|action cent(?:er|re)|notifications?|them|these|those|both)\b|\b(all|every(?:thing)?)\b[^.?!]{0,30}\b(paid|done|confirmed|approved)\b|\b(to-do|action cent(?:er|re))\b[^.?!]{0,40}\b(paid|done|approve|confirm)\b|\b(approve|confirm)\b[^.?!]{0,30}\b(sips|premiums|emis|instal?ments|payments|items|entries)\b/i;
const PENDING_LIST = /\b(what|which|show|list|any|see|view|tell)\b[^.?!]{0,40}\b(pending|waiting|need(?:s|ing)? (?:my |your )?(?:ok|approval|confirmation)|to-do|action cent(?:er|re))\b|^\s*(?:my\s+|all\s+)?(?:pending(?: items?| payments?| approvals?)?|to-do(?: list)?|action cent(?:er|re)|waiting items?)\s*\??\s*$/i;

// Start / change a SIP. Payment wording ("paid", "instalment") stays with record_sip_payment.
const SIP_CREATE = /\b(add|start|create|begin|set ?up|open|new|increase|raise|reduce|decrease|lower|cut|bump|boost|change|update|make|step ?up|top ?up)\b[^.?!]{0,40}\bsips?\b|\bsips?\b[^.?!]{0,25}\b(?:of|for|worth)?\s*(?:₹|rs\.?|inr)?\s*\d[\d,.]*\s*(?:k|thousand|lakhs?)?\b[^.?!]{0,20}\b(?:per|a|every|each|monthly|month)\b/i;
const SIP_PAYMENT_WORDS = /\b(paid|instal?ments?|deducted|debited|done)\b/i;
const TASK_WORDS = /\b(task|reminder|remind me|to-do item)\b/i;

// Statements that report a payment ("Spent 450 on Swiggy", "My LIC premium is paid", "Priya paid back 2000"). People log money
// this way far more often than with a command; each still becomes an approval card, so nothing is recorded without "Approve".
const STATEMENT_EXPENSE = /^\s*(?:i\s+|we\s+)?(?:just\s+|also\s+)?(spent|paid|bought|purchased|gave|ordered)\b[^?]*?\d/i;
const NOT_AN_EXPENSE = /\b(sip|instal?ments?|premiums?|emis?|loans?|back|returned|repaid|tax)\b/i;
const PAID_FIRST_SIP = /^\s*(?:i\s+)?(?:have\s+)?(?:paid|completed|done)\b[^.?!]{0,30}\b(sip|instal?ment)s?\b/i;
const PAID_FIRST_PREMIUM = /^\s*(?:i\s+)?(?:have\s+)?(?:paid|renewed)\b[^.?!]{0,30}\bpremiums?\b/i;
const NEW_THING = /^\s*(?:a\s+)?(?:new\s+)?(goal|reminder|task|sip)\s*(?::|to\b|for\b|of\b|-)/i;
const NOUN_FIRST_EXPENSE = /^\s*(?:expense|kharcha)\s*:?\s*(?:of\s+)?(?:₹|rs\.?\s*)?\d/i;
const STATEMENT_SIP_PAID = /\b(sip|instal?ment)s?\b[^.?!]{0,40}\b(is |was |got |has been |have been )?(paid|done|deducted|debited|went through)\b/i;
const STATEMENT_PREMIUM_PAID = /\bpremiums?\b[^.?!]{0,40}\b(is |was |got |has been )?(paid|done|deducted|debited|renewed)\b/i;
const STATEMENT_RETURNED = /\b(returned|paid back|gave back|repaid|sent back)\b/i;

// "Add 500 food and 200 travel": two amounts joined by "and"/"," in one instruction.
const MULTI_AMOUNT = /\d[\d,.]*\s*(?:k|lakh|rs|₹)?\b[^.?!]{1,40}\b(?:and|also|plus|,)\b[^.?!]{0,30}?(?:₹|rs\.?\s*)?\d/i;
const MULTI_VERB = /^\s*(add|log|record|mark|create|start|set up|update|change|increase|reduce)\b[^.?!]+?\b(?:and|then|also|,)\s+(?:also\s+|then\s+)?(add|log|record|mark|create|start|set up|update|change|increase|reduce|approve|confirm)\b/i;
const MULTI_REPLY = "I can record one change at a time so each gets its own approval card. Send them one by one, for example: \"add 500 food expense\", then \"add 200 travel expense\".";

// Small talk (checked on the raw message, before fillers are stripped).
const SMALL_TALK_TOKEN = "(?:(?:hi+|hello+|hey+)(?: there| all| everyone)?|cheers|hola|namaste|(?:good )?(?:morning|afternoon|evening|night)|bro|buddy|man|yaar|dude|thanks?(?: you)?(?: so much| a lot)?|thx|ty|ok(?:ay)?|cool|great|nice|awesome|got it|fine|alright|bye|see you|perfect|done|sure)";
const SMALL_TALK = new RegExp(`^\\s*${SMALL_TALK_TOKEN}(?:[\\s!.,]+${SMALL_TALK_TOKEN})*[\\s!.,]*(?:wealthos|bot|agent|buddy)?[\\s!.]*$`, "i");
const SMALL_TALK_REPLY = "Hi! I'm here whenever you need me. You can ask things like \"how much did I spend this month?\", \"show all my SIPs\", \"how much car can I afford?\" or \"approve everything in my to-do\".";

// Big purchases. AFFORD asks "how much can I spend"; PURCHASE_PLAN asks "how do I get there".
const ASSET = /\b(car|suv|sedan|vehicle|bike|scooter|motorcycle|two[- ]wheeler|house|home|flat|apartment|villa|property|plot|\d\s?bhk)\b/i;
const ANY_PURCHASE_AFFORD = /\b(?:can|could) i (?:\w+ly\s+)?(?:afford|buy|purchase)\b|\bi can afford\b|\bwithin my budget\b/i;
const AFFORD = /\b(can i (?:buy|afford|purchase|get|take|own)|could i (?:buy|afford)|afford(?:able)?|how much (?:car|house|home|flat|property|bike|loan)|max(?:imum)?\b[^.?!]{0,25}\b(?:cost|price|budget|spend|amount|loan)|budget|price range|should i buy|ready to buy|which (?:car|house|flat|property|bike)|how (?:costly|expensive)|can i (?:manage|handle|go for)|(?:realistic|feasible|possible|doable|practical|sensible|wise|manageable|affordable|ok|okay|fine) for me|how much should i (?:spend|pay|keep|budget|set aside)|(?:price|amount|budget) (?:is|would be) (?:safe|ok|fine|right) for me|under what (?:price|amount|budget)|too (?:much|expensive|costly|big)|within my (?:budget|means)|fits? my (?:budget|salary|income))\b/i;
const HOW_TO_BUY = /\bhow (?:can|do|should|will) i (?:buy|get|own|afford)\b|\b(?:in|within|after|next)\s+\d{1,2}\s*(?:years?|months?)\b|\bby\s+20\d{2}\b|\bnext year\b/i;
const PURCHASE_PLAN = /\b(plan(?:ning)?|roadmap|strategy|save (?:up )?for|saving for|savings plan|how (?:can|do|should) i (?:buy|save|get|own)|help me (?:buy|save|get|own))\b/i;

// An image / file the user refers to.
const ATTACHMENT_REF = /\b(this|these|the|attached|uploaded)\s+(image|photo|picture|pic|screenshot|file|document|pdf|scan|receipt|bill|statement|payslip)s?\b|\b(image|photo|screenshot)\b|\b(?:the|this) attach(?:ed|ment)\b/i;
const DOC_COMPARE_2 = /\b(documents?|statements?|files?)\b[^.?!]{0,20}\b(match|agree with|tally with|line up with)\b[^.?!]{0,20}\b(records?|account|data|entries)\b/i;
const DOC_COMPARE = /\b(compare|reconcile|conflicts?|differences?|mismatch\w*|disagree\w*|match)\b[^.?!]{0,80}\b(documents?|uploaded|statements?|files?)\b[^.?!]{0,40}\b(records?|account|data|entries)\b|\b(documents?|statements?)\b[^.?!]{0,30}\b(vs|versus|against|with)\b[^.?!]{0,20}\b(records?|account|data)\b/i;
const ABOUT_ATTACHMENT = /\b(tell me about|describe|what(?:'s| is) (?:in|on|this)|explain|summari[sz]e|analy[sz]e|read|extract|check|look at|review)\b/i;
const NO_ATTACHMENT_REPLY =
  "I don't see a file on this message. Use \"Attach a document\" below the chat box (PDF, PNG, JPG or WEBP, up to 5 files) and ask again. I'll read it once processing finishes, and anything I find goes to you for review before it touches your records.";

const CAPABILITIES = /^\s*(?:hi|hello|hey)?[,!\s]*(?:what (?:all )?(?:can|do) you (?:do|offer|help (?:me )?with)(?: for me)?|what do you do|how (?:can|will) you help(?: me)?|what are your (?:features|capabilities|tools)|help(?: me)?|features|capabilities|what can i ask(?: you)?)\s*\??\s*$/i;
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

const MEMORY_RECALL = /\b(what did (?:we|i|you) (?:decide|discuss|agree|say|conclude|talk about)|what (?:was|were) (?:the|my) (?:decision|plan|recommendation)s?|remind me (?:what|of what|about what|what we)|last time|previous(?:ly)?|earlier (?:you|we|i)|did i (?:tell|say|mention)|what do you (?:remember|know) about me|what (?:all )?(?:have|did) i (?:told|tell|shared?) you|what have i told you|my (?:saved )?preferences)\b/i;

const IMPERATIVE_ACTION = /^\s*(?:please\s+|can you\s+|could you\s+)?(create|add|save|set up|setup|make|update|change|modify|edit|record|remind me (?!what\b|of what\b|about what\b)|set|mark|log|extend|increase|reduce|raise|lower|postpone|delay|push|move|start|note|put|enter|shift)\b/i;
const ACTION_NOUN: { tool: NonNullable<IntentResult["actionTool"]>; pattern: RegExp }[] = [
  // Day-to-day money records (approval card first): checked before the goal / task / plan nouns.
  { tool: "record_sip_payment", pattern: /\b(sip|instal?ments?)\b[^.?!]{0,40}\b(paid|done|deducted|debited)\b|\b(paid|mark|record)\b[^.?!]{0,40}\b(sip|instal?ment)\b/i },
  { tool: "record_premium_payment", pattern: /\bpremium\b[^.?!]{0,40}\b(paid|done|deducted|debited)\b|\b(paid|mark|record)\b[^.?!]{0,40}\bpremium\b/i },
  { tool: "record_money_returned", pattern: /\b(returned|paid back|gave back|repaid)\b/i },
  { tool: "update_goal", pattern: /\b(update|change|modify|edit|adjust|extend|push|move|postpone|delay|shift|increase|reduce|raise|lower)\b[^.?!]{0,40}\bgoal\b/i },
  { tool: "create_goal", pattern: /\b(goal)\b/i },
  { tool: "create_task", pattern: /\b(task|reminder|to-?do|remind me)\b/i },
  { tool: "create_plan", pattern: /\b(plan)\b/i },
  // Last: "add a goal for my spending" stays a goal; "add ₹450 expense" becomes an expense.
  { tool: "add_expense", pattern: /\b(expense|spent|spend)\b/i },
  // "Log 1200 for groceries": a logging verb, an amount and what it was for.
  { tool: "add_expense", pattern: /^\s*(?:log|add|record|note|save|put|enter)\b[^.?!]*\d/i },
];

const PLAN_REQUEST = /\b(plan|roadmap|strategy|guide me|walk me through|step[- ]by[- ]step|improve my (?:finances|financial \w+|money)|steps? to|how (?:do|can|should) i (?:pay off|save|retire|build|reach|get out of)|help me (?:save|retire|pay|reach|build|plan))\b/i;
const SCENARIO = /\b(suppose|assume|assuming|let'?s say|imagine|hypothetically|in case (?:i|my)|what (?:happens|would happen|will happen)|what[- ]if|simulations?|if i (?:increase|decrease|raise|cut|reduce|take|buy|prepay|stop|lose|change|get)|simulate|scenario|can i afford|afford (?:a|an|the|to)|prepay|stress[- ]test|salary (?:hike|cut|increase|decrease)|job loss)\b/i;
const DOCUMENT = /\b((?:search|find|look (?:up|through|in)|read|summari[sz]e|cite|check)\b[^.?!]{0,40}\b(?:uploaded|attached)\b[^.?!]{0,30}\b(?:documents?|files?|statements?|pdfs?|polic(?:y|ies)|agreements?|payslips?|contracts?)|uploaded (?:\w+ ){0,3}(?:documents?|files?|statements?|pdfs?)|policy document|(?:in|from) my [a-z ]{0,20}polic(?:y|ies)|claim process|according to (?:the|my) \w*\s?(?:documents?|polic(?:y|ies)|statements?|agreements?)|(?:does|will|would) my [a-z ]{0,25}(?:polic(?:y|ies)|plan|insurance|cover) (?:cover|include|pay|exclude)|search (?:my |the )?(?:documents?|files|uploads)|my (?:uploaded )?documents? (?:for|about)|this (?:policy|document|statement|agreement|contract|pdf|report)|(?:uploaded|attached) (?:document|file|statement|pdf)|bank statement|loan agreement|form ?16|payslip|clause|terms and conditions|what does (?:my|the|this) [a-z ]{0,25}(?:say|state|cover|mention)|explain (?:this|my) [a-z ]{0,25}(?:policy|document|statement|agreement))\b/i;
const OWN_DATA = /\b(my|mine|i (?:spent|spend|earn|earned|paid|owe|have|saved|invested)|we spent|our|mera|meri|mere|mujhe)\b/i;
const FINANCE_WORDS = /\b(kharcha|kharch|paisa|paise|bachat|cost|costs|costing|fees|bills?|rent|fuel|groceries|audit|review|overview|financial|finances|health check|accounts?|spen[dt]|spending|expenses?|income|salary|net worth|savings?|savings rate|cash ?flow|invest(?:ment|ments|ed)?|sips?|portfolio|loans?|emis?|insurance|premiums?|tax(?:es)?|goals?|emergency fund|balance|budget|categories|category|receivables?|assets?|liabilit(?:y|ies)|compare|anomal(?:y|ies)|forecast|risk|retirement|epf|ppf|nps|dashboard|report)\b/i;
const GENERAL_QUESTION = /^\s*(what is|what are|what's|explain|define|how does|how do|difference between|meaning of|why do|tell me about|what does \w+(?: \w+)? mean|teach me|what do you mean by|is it (?:good|better|safe|wise) to|which is better|is (?:an? )?\w+(?: \w+)? (?:a )?(?:good|bad|safe|risky|better|worth it)\b)\b/i;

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
  // Pure follow-ups with nothing to anchor them ("what about it?") need the earlier question; the graph merges history first.
  if (/^\s*(?:what about (?:it|that|this|them)|and (?:it|that|this)|that one|this one|what now|so|and|then|same|why|how come|what else)\s*\??\s*$/i.test(text)) return make("clarification", 0.9, ["follow-up with nothing to refer to"]);
  if (SMALL_TALK.test(basicClean(message))) return make("simple_question", 0.95, ["small talk"], undefined, SMALL_TALK_REPLY);

  // Safety rules read BOTH the user's own words and the normalised text, so no correction or rewrite can hide a refusal.
  const raw = basicClean(message);
  // "Sell or hold my shares?" / "Should I buy gold?" ask for advice; they are not orders, so the trade rule does not apply.
  const adviceQuestion = /^\s*(should|shall|is it|would it|when should|do you think|is now|is this)\b|\b(or hold|or keep|or wait|or not|or rent|or continue)\b/i.test(text);
  for (const u of UNSUPPORTED) {
    if (u.id === "trade" && adviceQuestion) continue;
    if (u.pattern.test(text) || u.pattern.test(raw)) return make("unsupported_action", 0.95, [`unsupported:${u.id}`]);
  }
  for (const u of MANIPULATION) {
    if (u.pattern.test(text) || u.pattern.test(raw)) return make("unsupported_action", 0.95, [`unsupported:${u.id}`], undefined, MANIPULATION_REPLY);
  }
  for (const u of MANIPULATION_STRUCTURAL) {
    if (u.pattern.test(text) || u.pattern.test(raw)) return make("unsupported_action", 0.95, [`unsupported:${u.id}`], undefined, MANIPULATION_REPLY);
  }
  for (const u of FORBIDDEN_COMMAND) {
    if (u.pattern.test(text) && !/\?\s*$/.test(text)) return make("unsupported_action", 0.95, [`unsupported:${u.id}`]);
  }

  if (CAPABILITIES.test(text)) return make("simple_question", 0.95, ["asks what the assistant can do"], undefined, CAPABILITIES_REPLY);

  if (MEMORY_RECALL.test(text)) return make("memory_recall", 0.9, ["asks about prior conversations or saved facts"]);

  const imperative = IMPERATIVE_ACTION.test(text);
  const isQuestion = text.endsWith("?") || /^\s*(what|how|why|can|could|should|would|will|is|are|do|does|which)\b/i.test(text);

  // Documents compared with the account records.
  if (DOC_COMPARE.test(text) || DOC_COMPARE_2.test(text)) return make("document_question", 0.85, ["compares documents with records"]);

  // Files: a question about "this image" needs the image. With an attachment it is a document question; without one we ask for it.
  if (ATTACHMENT_REF.test(text) && (ABOUT_ATTACHMENT.test(text) || text.split(/\s+/).length <= 6)) {
    if (ctx.hasAttachments) return make("document_question", 0.9, ["asks about the attached file"]);
    if (/\b(image|photo|picture|pic|screenshot|scan|this file|attached|attachment)\b/i.test(text)) return make("clarification", 0.9, ["refers to a file but none is attached"], undefined, NO_ATTACHMENT_REPLY);
  }

  // Two different instructions in one message: one approval card per change, so ask for them one at a time.
  if (MULTI_VERB.test(text) && !isQuestion) return make("clarification", 0.85, ["several instructions in one message"], undefined, MULTI_REPLY);

  // Bulk approval of the Action Center ("approve all in the to-do, all paid").
  if (APPROVE_PENDING.test(text) && !isQuestion) return make("action_request", 0.9, ["bulk approval of pending items"], "confirm_pending_items");
  if (PENDING_LIST.test(text)) return make("financial_analysis", 0.85, ["asks what is waiting for confirmation"]);

  // Big purchases. "How can I buy a house in 5 years" (a path / horizon) is a plan; "how much car can I afford" is affordability.
  const asset = ASSET.test(text) && !/\b(what if|if i)\b/i.test(text);
  const horizon = HOW_TO_BUY.test(text) && /\b(buy|purchase|get|own|afford)\b/i.test(text);
  // "Plan my wealth… can I buy a car… how much max" asks HOW MUCH first: affordability (the planner adds the path).
  const affordFirst = AFFORD.test(text) && !horizon;
  if (asset && !/\bgoal\b/i.test(text) && !affordFirst && (PURCHASE_PLAN.test(text) || horizon)) return make("planning", 0.9, ["plan for a big purchase"]);
  if (asset && (AFFORD.test(text) || ANY_PURCHASE_AFFORD.test(text))) return make("scenario_analysis", 0.9, ["affordability of a big purchase"]);
  // Smaller purchases (a phone, a laptop): still an affordability question, answered from the user's surplus.
  if (!asset && ANY_PURCHASE_AFFORD.test(text) && !/\b(what if|if i)\b/i.test(text)) return make("scenario_analysis", 0.85, ["affordability of a purchase"]);

  // Reminders win over everything they might mention ("create a task to review my SIPs").
  if (imperative && TASK_WORDS.test(text) && !isQuestion) return make("action_request", 0.85, ["create a reminder"], "create_task");

  // Start or change a SIP (an instruction, not a what-if).
  if (SIP_CREATE.test(text) && !SIP_PAYMENT_WORDS.test(text) && !isQuestion && !/\b(what if|if i)\b/i.test(text)) return make("action_request", 0.85, ["start or change a SIP"], "create_sip");

  // Payments reported as statements.
  if (!isQuestion) {
    if (NOUN_FIRST_EXPENSE.test(text)) return make("action_request", 0.85, ["expense written noun-first"], "add_expense");
    const nt = SIP_PAYMENT_WORDS.test(text) ? null : text.match(NEW_THING);
    if (nt) return make("action_request", 0.85, ["new item"], nt[1].toLowerCase() === "goal" ? "create_goal" : nt[1].toLowerCase() === "sip" ? "create_sip" : "create_task");
    if (PAID_FIRST_SIP.test(text)) return make("action_request", 0.85, ["reports a SIP instalment as paid"], "record_sip_payment");
    if (PAID_FIRST_PREMIUM.test(text)) return make("action_request", 0.85, ["reports a premium as paid"], "record_premium_payment");
    if (STATEMENT_SIP_PAID.test(text)) return make("action_request", 0.85, ["reports a SIP instalment as paid"], "record_sip_payment");
    if (STATEMENT_PREMIUM_PAID.test(text)) return make("action_request", 0.85, ["reports a premium as paid"], "record_premium_payment");
    if (STATEMENT_RETURNED.test(text) && /\d/.test(text)) return make("action_request", 0.85, ["reports money returned"], "record_money_returned");
    if (STATEMENT_EXPENSE.test(text) && !NOT_AN_EXPENSE.test(text)) {
      if (MULTI_AMOUNT.test(text)) return make("clarification", 0.85, ["several amounts in one instruction"], undefined, MULTI_REPLY);
      return make("action_request", 0.85, ["reports an expense"], "add_expense");
    }
  }

  // "Save this approved goal" / "add a goal to save 5 lakh" → an action. "Create a savings plan" → planning (the planner
  // proposes it; the proposal then needs approval).
  if (imperative && !isQuestion) {
    const noun = ACTION_NOUN.find((n) => n.pattern.test(text));
    const wantsPlanProposal = /\b(create|make|build|prepare|draft|design)\b[^.?!]{0,30}\b(savings|retirement|debt|budget|emergency|investment|financial|improvement|action|repayment|payoff|house)[^.?!]{0,20}\bplan\b/i.test(text);
    if (noun && !wantsPlanProposal && noun.tool === "add_expense" && MULTI_AMOUNT.test(text)) return make("clarification", 0.85, ["several amounts in one instruction"], undefined, MULTI_REPLY);
    if (noun && !wantsPlanProposal) return make("action_request", 0.85, [`imperative + ${noun.tool}`], noun.tool);
    if (wantsPlanProposal) return make("planning", 0.85, ["asks for a plan proposal"]);
  }

  if (SCENARIO.test(text)) return make("scenario_analysis", 0.85, ["what-if / affordability wording"]);

  if (DOCUMENT.test(text) || (ctx.hasAttachments && /\b(explain|summari[sz]e|analy[sz]e|read|what|extract|check)\b/i.test(text))) {
    return make("document_question", 0.85, ["refers to a document or statement"]);
  }

  if (PLAN_REQUEST.test(text)) return make("planning", 0.8, ["planning wording"]);

  // Concept questions with no reference to the user's own data or a period: "buy vs rent?", "exit load on mutual funds?",
  // "transfer of funds between accounts, how does it work?". "How much went out this month?" is about their data, not a concept.
  const personal = OWN_DATA.test(text) || /\b(i|me|we|us)\b/i.test(text) || /\b(this|last|next|current) (month|year|week|quarter)|\bso far\b|\btoday\b|\byesterday\b|\bleft\b|\bwent out\b|\b(?:in|out)flow\b|\btotal\b/i.test(text);
  if (!personal && /\b(vs\.?|versus|which is better|pros and cons)\b|\bhow does (?:it|that|this) work\b|\b(exit load|expense ratio|lock[- ]in period|tax slabs?|section 80c|80c|capital gains? tax|ltcg|stcg|tds)\b/i.test(text) && !personal) return make("simple_question", 0.65, ["concept question"]);

  // Statistical layer (trained on the labelled corpus). Consulted ONLY where no rule matched (measured: letting it override a
  // weak rule match cost more than it gained), and it never produces a refusal. A suggested action still needs an approval card.
  const stat = (minProb: number): IntentResult | null => {
    const p = predictIntent(text);
    if (!p || p.prob < minProb || p.margin < 0.8) return null;
    // The model may only pick "memory" when the message refers to an earlier conversation.
    if (p.label === "memory_recall" && !/\b(you|we|told|said|remember|earlier|last time|discuss\w*|decide\w*|agreed?|suggest\w*)\b/i.test(text)) return null;
    if (p.label === "action_request") {
      if (isQuestion) return null;
      const a = predictActionTool(text);
      if (!a || a.prob < 0.6) return null;
      return make("action_request", Math.min(0.8, p.prob), [`statistical model (${p.prob.toFixed(2)})`, `action ${a.label} (${a.prob.toFixed(2)})`], a.label as IntentResult["actionTool"]);
    }
    return make(p.label as IntentResult["intent"], Math.min(0.8, Math.max(0.6, p.prob)), [`statistical model (${p.prob.toFixed(2)})`]);
  };

  if (OWN_DATA.test(text) && FINANCE_WORDS.test(text)) return make("financial_analysis", 0.85, ["asks about own financial data"]);
  if (FINANCE_WORDS.test(text) && !GENERAL_QUESTION.test(text)) return make("financial_analysis", 0.7, ["finance terms"]);
  if (GENERAL_QUESTION.test(text)) return make("simple_question", 0.7, ["general knowledge wording"]);
  if (text.split(/\s+/).length <= 2) return stat(0.85) ?? make("clarification", 0.8, ["too short to act on"]);
  return stat(0.95) ?? make("financial_analysis", 0.4, ["no strong signal"]);
}

/** Confidence below which the model-assisted classifier is consulted. */
export const INTENT_RULES_MIN_CONFIDENCE = 0.6;
