import { smallPurchaseVerdict } from "../analysis/category-spending";
import { addMonths, loanRemaining, nextDueDate, prepayVsInvest } from "../analysis/obligations";
import { frequencyClaims, isPolicyDocument, policyHighlights } from "../analysis/policy-highlights";
import { horizonFromText, projectWealth, salaryGrowthFromText } from "../analysis/wealth-projection";
import { extractPolicyFacts } from "../../../documents/extraction/policy-extractor";
import { sanitizeUntrusted } from "../security/untrusted-content";
import { InvestmentPortfolioService } from "../../../investments/investment-portfolio.service";
import { Injectable, Logger, OnModuleInit, Optional } from "@nestjs/common";
import { z } from "zod";
import { PrismaService } from "../../../prisma/prisma.service";
import { formatINR } from "../../../common/utils/currency.util";
import { InvestmentLedgerService } from "../../../investments/investment-ledger.service";
import { supportsContributionSchedule } from "../../../investments/investment-sip.util";
import { AlertsService } from "../../../alerts/alerts.service";
import { FinancialAuditService } from "../analysis/financial-audit.service";
import {
  ASSUMPTIONS,
  Asset,
  MoneyProfile,
  affordability,
  headroom,
  assetFromText,
  monthlyEquivalent,
  planPurchase,
  priceFromText,
  roundEstimate,
  targetDateFrom,
  yearsFromText,
} from "../analysis/affordability";
import { ToolForbiddenError } from "./agent-tool.types";
import { ToolRegistryService } from "./tool-registry.service";
import { amountFromText } from "./money-action-tools.service";
import { sanitizeUntrusted } from "../security/untrusted-content";

// Planning and day-to-day tools added after reviewing real conversations with the agent:
//   affordability_check   "can I buy a car / how much house can I afford"          (read-only, deterministic)
//   purchase_planner      "plan a 50 lakh house by 2056"                            (read-only; may PROPOSE a goal)
//   sip_overview          "all sip" / "list my SIPs"                                (read-only)
//   pending_confirmations "what needs my OK"                                        (read-only)
//   create_sip            "start a 5k SIP in Axis Bluechip"                         (HIGH: approval card)
//   confirm_pending_items "approve everything in the to-do, all paid"               (HIGH: approval card)
// Every figure comes from the user's records (FinancialAuditService) and the published maths in analysis/affordability.ts.
// Writes go through the same service methods the pages use, after the user approves the exact items shown.

const ISO_DATE = z.string().refine((s) => !Number.isNaN(Date.parse(s)), "must be an ISO date");
const inr = (n: number): string => formatINR(Math.round(n));
const est = (n: number): string => formatINR(roundEstimate(n));
const today = (): string => new Date().toISOString().slice(0, 10);
const pct = (n: number): string => `${Math.round(n * 10) / 10}%`;
const yearsLabel = (y: number): string => (Number.isInteger(y) ? `${y} year${y === 1 ? "" : "s"}` : `${y} years`);
const yearsAdj = (y: number): string => `${Number.isInteger(y) ? y : Math.round(y * 10) / 10}-year`;

export const affordabilitySchema = z.object({ asset: z.enum(["car", "house", "bike", "other"]), price: z.number().positive().max(1e11).optional() }).strict();
export const purchasePlannerSchema = z
  .object({ asset: z.enum(["car", "house", "bike", "other"]), todayCost: z.number().positive().max(1e11).optional(), years: z.number().positive().max(60).optional() })
  .strict();
export const readAttachmentSchema = z.object({ documentId: z.string().min(1).max(64) }).strict();
export const createSipSchema = z
  .object({
    investmentId: z.string().min(1).max(64),
    investmentName: z.string().max(120),
    amount: z.number().min(100).max(1e8),
    frequency: z.enum(["WEEKLY", "BIWEEKLY", "MONTHLY", "QUARTERLY", "YEARLY"]),
    contributionDay: z.number().int().min(1).max(31).optional(),
    isChange: z.boolean(),
  })
  .strict();
export const confirmPendingSchema = z
  .object({ items: z.array(z.object({ alertId: z.string().min(1).max(64), title: z.string().max(200), kind: z.string().max(40) }).strict()).min(1).max(25) })
  .strict();

type CreateSipInput = z.infer<typeof createSipSchema>;
type ConfirmPendingInput = z.infer<typeof confirmPendingSchema>;
type PendingItem = ConfirmPendingInput["items"][number];

/** Action Center items the agent may confirm in bulk. Money returned (RECEIVABLE) is excluded: "all paid" does not tell us how much came back. */
const CONFIRMABLE = new Set(["SIP_INSTALMENT", "PREMIUM", "RECURRING", "GOAL_PLAN", "EMI"]);
const VERB_FOR: Record<string, "PAID" | "CONFIRM"> = { SIP_INSTALMENT: "PAID", PREMIUM: "PAID", EMI: "PAID", RECURRING: "CONFIRM", GOAL_PLAN: "CONFIRM" };
const KIND_LABEL: Record<string, string> = { SIP_INSTALMENT: "SIP", PREMIUM: "Insurance premium", EMI: "Loan EMI", RECURRING: "Recurring entry", GOAL_PLAN: "Goal contribution" };

/** Which Action Center kinds the user's words narrow to ("approve all SIPs" -> SIPs only). Empty = all. */
export function kindsFromText(text: string): string[] {
  const kinds: string[] = [];
  if (/\bsips?\b|\binstal?ments?\b/i.test(text)) kinds.push("SIP_INSTALMENT");
  if (/\b(premiums?|insurance|polic(?:y|ies))\b/i.test(text)) kinds.push("PREMIUM");
  if (/\b(emis?|loans?)\b/i.test(text)) kinds.push("EMI");
  if (/\bgoals?\b/i.test(text)) kinds.push("GOAL_PLAN");
  if (/\b(recurring|bills?|salary|rent|subscriptions?)\b/i.test(text)) kinds.push("RECURRING");
  return kinds;
}

export function frequencyFromText(text: string): "WEEKLY" | "BIWEEKLY" | "MONTHLY" | "QUARTERLY" | "YEARLY" | null {
  if (/\b(bi-?weekly|fortnight(?:ly)?|every two weeks)\b/i.test(text)) return "BIWEEKLY";
  if (/\b(weekly|every week|per week)\b/i.test(text)) return "WEEKLY";
  if (/\b(quarterly|every quarter|per quarter)\b/i.test(text)) return "QUARTERLY";
  if (/\b(yearly|annual(?:ly)?|every year|per year)\b/i.test(text)) return "YEARLY";
  if (/\b(monthly|every month|per month|a month|each month|pm|p\.m\.)\b/i.test(text)) return "MONTHLY";
  return null;
}

export function dayFromText(text: string): number | undefined {
  const m = text.match(/\b(?:on|every|date|day)\s+(?:the\s+)?(\d{1,2})(?:st|nd|rd|th)?\b/i) ?? text.match(/\b(\d{1,2})(?:st|nd|rd|th)\s+(?:of\s+)?(?:every|each)\s+month\b/i);
  if (!m) return undefined;
  const d = Number(m[1]);
  return d >= 1 && d <= 31 ? d : undefined;
}

const words = (s: string) => s.toLowerCase().split(/[^a-z0-9]+/).filter((w) => w.length >= 3 && !["sip", "sips", "fund", "the", "for", "per", "month", "start", "add", "one", "new", "investment", "invest", "monthly", "every"].includes(w));
function matchHolding<T extends { name: string }>(items: T[], message: string): T | null {
  const msg = new Set(words(message));
  const hits = items.filter((i) => words(i.name).some((w) => msg.has(w)));
  return hits.length === 1 ? hits[0] : null;
}

export type PreparedPlanningAction =
  | { ok: true; tool: "create_sip" | "confirm_pending_items"; input: Record<string, unknown> }
  | { ok: false; tool: "create_sip" | "confirm_pending_items"; question: string };

@Injectable()
export class PlanningToolsService implements OnModuleInit {
  private readonly logger = new Logger(PlanningToolsService.name);

  constructor(
    private registry: ToolRegistryService,
    private prisma: PrismaService,
    private audit: FinancialAuditService,
    private ledger: InvestmentLedgerService,
    @Optional() private alerts?: AlertsService,
    @Optional() private portfolio?: InvestmentPortfolioService,
  ) {}

  onModuleInit(): void {
    this.registry.register({
      name: "affordability_check",
      description: "How much car, house or other big purchase the user can afford from their own income, spending, EMIs, SIPs and cash, with the limiting rule named.",
      risk: "LOW",
      schema: affordabilitySchema,
      execute: async (ctx, input: z.infer<typeof affordabilitySchema>) => this.runAffordability(ctx.userId, input.asset, input.price ?? null),
    });

    this.registry.register({
      name: "premium_overview",
      description: "Every insurance policy's next premium: due date, amount, frequency, Auto/Ask mode, and what is due in the next 30 and 90 days.",
      risk: "LOW",
      schema: z.object({}).strict(),
      execute: async (ctx) => this.runPremiumOverview(ctx.userId),
    });

    this.registry.register({
      name: "policy_details",
      description: "Every insurance policy in detail: cover, premium, frequency, renewal, nominee and next due date from the user's records, plus the key terms quoted from each uploaded policy document (waiting periods, co-pay, room rent, bonuses, riders, exclusions).",
      risk: "LOW",
      timeoutMs: 30_000,
      schema: z.object({ question: z.string().max(500).optional() }).strict(),
      execute: async (ctx, input: { question?: string }) => this.runPolicyDetails(ctx.userId, input.question ?? ""),
    });

    this.registry.register({
      name: "wealth_projection",
      description: "Projects net worth N years ahead from the user's income, spending, investments, cash, property and loans, with yearly salary hikes (a stated % or the industry norm), inflation and returns; conservative / base / optimistic cases, also in today's money.",
      risk: "LOW",
      timeoutMs: 30_000,
      schema: z.object({ question: z.string().max(500).optional() }).strict(),
      execute: async (ctx, input: { question?: string }) => this.runWealthProjection(ctx.userId, input.question ?? ""),
    });

    this.registry.register({
      name: "loan_overview",
      description: "Each loan's outstanding amount, rate, EMI, months left, payoff date and interest still to pay; can focus on one loan (home, car…).",
      risk: "LOW",
      schema: z.object({ question: z.string().max(500).optional() }).strict(),
      execute: async (ctx, input: { question?: string }) => this.runLoanOverview(ctx.userId, input.question ?? ""),
    });

    this.registry.register({
      name: "prepay_vs_invest",
      description: "Compares prepaying a loan with investing the same money: interest saved and months cut versus the estimated growth of the investment, with the emergency fund checked first.",
      risk: "LOW",
      schema: z.object({ question: z.string().max(500).optional(), amount: z.number().positive().optional() }).strict(),
      execute: async (ctx, input: { question?: string; amount?: number }) => this.runPrepayVsInvest(ctx.userId, input.question ?? "", input.amount ?? null),
    });

    this.registry.register({
      name: "portfolio_returns",
      description: "Portfolio return: total gain (realised + unrealised + dividends − fees), return %, XIRR, and the best and worst holdings.",
      risk: "LOW",
      schema: z.object({}).strict(),
      execute: async (ctx) => this.runPortfolioReturns(ctx.userId),
    });

    this.registry.register({
      name: "purchase_planner",
      description: "Inflation- and return-aware savings plan to buy a house, car or other asset by a target year; proposes a goal the user can approve.",
      risk: "LOW",
      schema: purchasePlannerSchema,
      execute: async (ctx, input: z.infer<typeof purchasePlannerSchema>) => this.runPurchasePlan(ctx.userId, input.asset, input.todayCost ?? null, input.years ?? null),
    });

    this.registry.register({
      name: "sip_overview",
      description: "Every SIP with amount, frequency, day, Auto/Ask mode, status, next due date and instalments waiting for confirmation.",
      risk: "LOW",
      schema: z.object({}).strict(),
      execute: async (ctx) => this.runSipOverview(ctx.userId),
    });

    this.registry.register({
      name: "pending_confirmations",
      description: "Lists the Action Center items waiting for the user's OK (SIPs, premiums, EMIs, recurring entries, goal contributions).",
      risk: "LOW",
      schema: z.object({}).strict(),
      execute: async (ctx) => this.runPending(ctx.userId),
    });

    this.registry.register({
      name: "read_attachment",
      description: "Reads a file the user attached to this message (PDF, photo, screenshot): what it says, and any transactions staged from it. Waits briefly while the file is still being read.",
      risk: "LOW",
      timeoutMs: 40_000,
      schema: readAttachmentSchema,
      authorizeResources: async (ctx, input: z.infer<typeof readAttachmentSchema>) => {
        const doc = await this.prisma.client.document.findFirst({ where: { id: input.documentId, userId: ctx.userId }, select: { id: true } });
        if (!doc) throw new ToolForbiddenError();
      },
      execute: async (ctx, input: z.infer<typeof readAttachmentSchema>) => this.runReadAttachment(ctx.userId, input.documentId),
    });

    this.registry.register({
      name: "create_sip",
      description: "Starts (or changes the amount of) a SIP schedule on one of the user's existing holdings, in Ask-me mode by default.",
      risk: "HIGH",
      schema: createSipSchema,
      summarize: (i: CreateSipInput) => `${i.isChange ? "Change" : "Start"} SIP in ${i.investmentName}: ${inr(i.amount)} ${i.frequency.toLowerCase()}`,
      preview: (i: CreateSipInput) => [
        { label: "Holding", value: i.investmentName },
        { label: "Amount", value: inr(i.amount) },
        { label: "Frequency", value: i.frequency.toLowerCase() },
        { label: "Day", value: i.contributionDay ? String(i.contributionDay) : "same day as the start date" },
        { label: "Starts", value: i.isChange ? `from ${today()} (earlier instalments unchanged)` : today() },
        { label: "Confirmation", value: "Ask me before recording each instalment" },
      ],
      authorizeResources: async (ctx, input: CreateSipInput) => {
        const inv = await this.prisma.client.investment.findFirst({ where: { id: input.investmentId, userId: ctx.userId }, select: { id: true } });
        if (!inv) throw new ToolForbiddenError();
      },
      execute: async (ctx, input: z.infer<typeof createSipSchema>) => {
        const inv = await this.prisma.client.investment.findFirst({ where: { id: input.investmentId, userId: ctx.userId }, select: { contributionStartDate: true, sipMode: true, sipActive: true } });
        const keepStart = input.isChange && inv?.contributionStartDate ? inv.contributionStartDate.toISOString().slice(0, 10) : today();
        const mode = inv?.sipMode && inv.sipMode !== "OFF" ? inv.sipMode : "ASK";
        await this.ledger.setSipSchedule(ctx.userId, input.investmentId, {
          monthlyContribution: input.amount,
          frequency: input.frequency,
          ...(input.contributionDay ? { contributionDay: input.contributionDay } : {}),
          startDate: keepStart,
          active: true,
          mode,
          ...(input.isChange ? { effectiveFrom: today() } : {}),
        } as never);
        return {
          text: `${input.isChange ? "Updated" : "Started"} the SIP in ${input.investmentName}: ${inr(input.amount)} ${input.frequency.toLowerCase()}. Each instalment will ${mode === "AUTO" ? "be recorded automatically" : "ask for your OK in the Action Center"} on its due date.`,
          evidence: [{ kind: "platform_data", label: "SIP schedule saved", source: "investments", detail: input.investmentId }],
          data: { investmentId: input.investmentId },
        };
      },
    });

    this.registry.register({
      name: "confirm_pending_items",
      description: "Confirms the exact Action Center items the user approved (SIP instalments, premiums, EMIs, recurring entries, goal contributions) as paid/done.",
      risk: "HIGH",
      schema: confirmPendingSchema,
      summarize: (i: ConfirmPendingInput) => `Mark ${i.items.length} pending item${i.items.length === 1 ? "" : "s"} as paid/done`,
      preview: (i: ConfirmPendingInput) => i.items.slice(0, 12).map((x: PendingItem, n: number) => ({ label: `${n + 1}. ${KIND_LABEL[x.kind] ?? "Item"}`, value: x.title })),
      authorizeResources: async (ctx, input: ConfirmPendingInput) => {
        const ids = input.items.map((x: PendingItem) => x.alertId);
        const owned = await this.prisma.client.alert.count({ where: { id: { in: ids }, userId: ctx.userId } });
        if (owned !== new Set(ids).size) throw new ToolForbiddenError();
      },
      execute: async (ctx, input: z.infer<typeof confirmPendingSchema>) => {
        if (!this.alerts) return { text: "The Action Center isn't available right now, so nothing was changed.", handled: false };
        const done: string[] = [];
        const already: string[] = [];
        const failed: string[] = [];
        for (const item of input.items) {
          try {
            await this.alerts.act(ctx.userId, item.alertId, VERB_FOR[item.kind] ?? "CONFIRM");
            done.push(item.title);
          } catch (err) {
            const msg = (err as Error).message ?? "";
            if (/already handled/i.test(msg)) already.push(item.title);
            else failed.push(`${item.title} (${msg.slice(0, 80) || "could not be confirmed"})`);
          }
        }
        const lines = [`Confirmed ${done.length} of ${input.items.length} item${input.items.length === 1 ? "" : "s"}.`];
        if (done.length) lines.push("", "**Done**", ...done.map((t) => `• ${t}`));
        if (already.length) lines.push("", "**Already handled earlier**", ...already.map((t) => `• ${t}`));
        if (failed.length) lines.push("", "**Not done — please check these on their page**", ...failed.map((t) => `• ${t}`));
        return { text: lines.join("\n"), evidence: [{ kind: "platform_data", label: "Action Center items confirmed", source: "alerts", detail: `${done.length} confirmed` }], data: { confirmed: done.length, alreadyHandled: already.length, failed: failed.length } };
      },
    });
  }

  // --- action preparation (nothing runs here) -------------------------------------------------------------------------

  async prepare(userId: string, tool: "create_sip" | "confirm_pending_items", message: string): Promise<PreparedPlanningAction> {
    return tool === "create_sip" ? this.prepareSip(userId, message) : this.preparePending(userId, message);
  }

  private async prepareSip(userId: string, message: string): Promise<PreparedPlanningAction> {
    const tool = "create_sip" as const;
    const amount = priceFromText(message) ?? amountFromText(message.replace(/\b(19|20|21)\d{2}\b/g, ""));
    const holdings = (await this.prisma.client.investment.findMany({ where: { userId }, select: { id: true, name: true, type: true, sipActive: true, monthlyContribution: true, contributionFrequency: true }, orderBy: { name: "asc" }, take: 200 })).filter((h) => supportsContributionSchedule(h.type as never));
    const match = matchHolding(holdings, message);
    if (!match) {
      const names = holdings.slice(0, 8).map((h) => h.name);
      return {
        ok: false,
        tool,
        question: [
          `Which fund should the ${amount ? `${inr(amount)} ` : ""}SIP go into?`,
          names.length ? `Your holdings: ${names.join(", ")}.` : "You don't have a holding that supports a SIP yet.",
          'Say it like: "Start a 5k monthly SIP in ' + (names[0] ?? "Axis Bluechip") + ' on the 5th".',
          "For a brand-new fund, add it once on the Investments page (it needs its current value), then ask me again. Nothing has been changed.",
        ].join(" "),
      };
    }
    const isChange = match.sipActive && match.monthlyContribution !== null;
    const current = match.monthlyContribution !== null ? Number(match.monthlyContribution) : null;
    // "Increase my SIP by 2k / by 10%" changes the current amount; "make it 7k" sets it.
    const byPct = message.match(/\bby\s+(\d+(?:\.\d+)?)\s*%/i);
    const up = /\b(increase|raise|step ?up|top ?up|add)\b[^.?!]*\bby\b/i.test(message);
    const down = /\b(reduce|decrease|lower|cut)\b[^.?!]*\bby\b/i.test(message);
    let target = amount;
    if (isChange && current !== null && (up || down)) {
      const delta = byPct ? (current * Number(byPct[1])) / 100 : amount ?? 0;
      target = Math.round(up ? current + delta : current - delta);
    }
    if (!target || target <= 0) return { ok: false, tool, question: `How much should the SIP in ${match.name} be? For example: "₹5,000 every month on the 5th". Nothing has been changed.` };
    const day = dayFromText(message);
    return { ok: true, tool, input: { investmentId: match.id, investmentName: match.name, amount: target, frequency: frequencyFromText(message) ?? (isChange && match.contributionFrequency !== "ONE_TIME" ? match.contributionFrequency : "MONTHLY"), ...(day ? { contributionDay: day } : {}), isChange } };
  }

  private async confirmableAlerts(userId: string) {
    if (!this.alerts) return { items: [], duplicates: [] as { title: string }[] };
    await this.alerts.refresh(userId, { maxAgeMs: 60_000 }).catch(() => undefined);
    const open = (await this.alerts.list(userId)).filter((a) => a.actionKind && CONFIRMABLE.has(a.actionKind));
    const isDup = (a: (typeof open)[number]) => typeof (a.actionPayload as unknown as Record<string, unknown> | null)?.possibleDuplicateOf === "string";
    return { items: open.filter((a) => !isDup(a)), duplicates: open.filter(isDup) };
  }

  private async preparePending(userId: string, message: string): Promise<PreparedPlanningAction> {
    const tool = "confirm_pending_items" as const;
    const { items, duplicates } = await this.confirmableAlerts(userId);
    const kinds = kindsFromText(message);
    const chosen = (kinds.length ? items.filter((a) => kinds.includes(a.actionKind!)) : items).slice(0, 25);
    if (chosen.length === 0) {
      const dupNote = duplicates.length ? ` ${duplicates.length} item${duplicates.length === 1 ? " looks" : "s look"} like ${duplicates.length === 1 ? "it was" : "they were"} already added to Expenses, so please review ${duplicates.length === 1 ? "it" : "them"} in the Action Center.` : "";
      return { ok: false, tool, question: `Nothing ${kinds.length ? "of that kind " : ""}is waiting for your OK right now.${dupNote}` };
    }
    return { ok: true, tool, input: { items: chosen.map((a) => ({ alertId: a.id, title: a.title.slice(0, 200), kind: a.actionKind! })) } };
  }

  // --- read-only tools --------------------------------------------------------------------------------------------------

  /** The user's money picture in the shape the affordability maths needs. */
  async profile(userId: string): Promise<MoneyProfile> {
    const audit = await this.audit.collect(userId);
    const s = audit.snapshot;
    const thisMonth = s.monthlyIncome !== null && s.monthlyIncome > 0 ? s.monthlyIncome : null;
    const income = thisMonth ?? s.referenceIncome?.amount ?? null;
    const avg = s.spending && s.spending.completeMonthsUsed > 0 ? s.spending.averageMonthly : null;
    return {
      monthlyIncome: income,
      incomeBasis: thisMonth !== null ? "this month's income" : s.referenceIncome?.basis ?? "no income recorded",
      monthlyExpenses: avg ?? s.monthlyExpenses,
      expensesBasis: avg !== null && s.spending ? `average spending over ${s.spending.completeMonthsUsed} complete month${s.spending.completeMonthsUsed === 1 ? "" : "s"}` : "this month's spending so far",
      existingEmi: s.loans?.totalEmi ?? 0,
      committedSip: s.activeSipMonthly ?? 0,
      goalContributions: (s.goals ?? []).filter((g) => !g.archived).reduce((t, g) => t + (g.monthlyContribution || 0), 0),
      emergencyBalance: s.emergencyFund?.balance ?? 0,
      essentialMonthly: s.emergencyFund?.avgMonthlyEssentialExpenses ?? null,
      liquidCash: s.netWorth?.availableCash ?? 0,
    };
  }

  // ---- obligations and returns ------------------------------------------------------------------------------------

  async runPremiumOverview(userId: string) {
    const now = new Date();
    const policies = await this.prisma.client.insurancePolicy.findMany({ where: { userId }, orderBy: { renewalDate: "asc" } });
    if (policies.length === 0) return { text: "You have no insurance policies recorded yet. Add them under Protect to see their premium dates here.", handled: true, followUps: ["Am I underinsured?"] };
    const today = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
    const rows = policies.map((p) => {
      const anchor = p.premiumStartDate ?? p.renewalDate;
      const next = nextDueDate(anchor, String(p.premiumFrequency), now);
      const days = next ? Math.round((next.getTime() - today.getTime()) / 86_400_000) : null;
      return { p, next, days, amount: Number(p.premiumAmount), lapsed: p.renewalDate < today && !p.premiumStartDate };
    }).sort((a, b) => (a.next?.getTime() ?? Infinity) - (b.next?.getTime() ?? Infinity));
    const fmt = (d: Date) => d.toLocaleDateString("en-IN", { day: "numeric", month: "short", year: "numeric", timeZone: "UTC" });
    const freq = (f: string) => f.toLowerCase().replace("_", "-");
    const mode = (m: string) => (m === "AUTO" ? "Auto" : m === "ASK" ? "Ask me" : "Not tracked");
    const in30 = rows.filter((r) => r.days !== null && r.days <= 30);
    const in90 = rows.filter((r) => r.days !== null && r.days <= 90);
    const sum = (xs: typeof rows) => xs.reduce((t, r) => t + r.amount, 0);
    const lines = [
      "## Upcoming insurance premiums",
      "",
      `**Next 30 days: ${inr(sum(in30))}** (${in30.length} premium${in30.length === 1 ? "" : "s"}) · next 90 days: ${inr(sum(in90))} (${in90.length}).`,
      "",
      "| Policy | Premium | Frequency | Next due | In | Mode |",
      "|---|---:|---|---|---:|---|",
      ...rows.map((r) => `| ${r.p.provider} (${r.p.type.toLowerCase().replace(/_/g, " ")}) | ${inr(r.amount)} | ${freq(String(r.p.premiumFrequency))} | ${r.next ? fmt(r.next) : "—"} | ${r.days === null ? "—" : `${r.days} day${r.days === 1 ? "" : "s"}`} | ${mode(String(r.p.premiumMode))} |`),
    ];
    const lapsed = rows.filter((r) => r.lapsed);
    const warnings = lapsed.map((r) => `${r.p.provider} (${r.p.type.toLowerCase().replace(/_/g, " ")}): its renewal date ${fmt(r.p.renewalDate)} has passed. If you renewed it, update the renewal date under Protect; the next due date above assumes it was renewed.`);
    const notTracked = rows.filter((r) => String(r.p.premiumMode) === "OFF").length;
    return {
      text: lines.join("\n"),
      handled: true,
      warnings,
      recommendations: notTracked > 0 ? [`${notTracked} polic${notTracked === 1 ? "y is" : "ies are"} not on a premium schedule. Set them to Auto or Ask me under Protect so each premium is recorded once, on time.`] : [],
      evidence: [{ kind: "platform_data" as const, label: `${rows.length} insurance policies`, source: "premium_overview", detail: "next due from the first-premium or renewal date and the premium frequency" }],
      calculations: [{ label: "Premiums due in the next 30 days", value: inr(sum(in30)), method: "Sum of premiums whose next due date is within 30 days", source: "premium_overview" }],
      followUps: ["Am I underinsured?", "Record my term premium as paid"],
    };
  }

  private pickLoans<T extends { type: unknown; lender: string }>(loans: T[], question: string): T[] {
    const q = question.toLowerCase();
    const typeWords: [RegExp, string][] = [[/\b(home|house|housing|flat)\b/, "HOME"], [/\b(car|vehicle|auto)\b/, "CAR"], [/\b(education|student)\b/, "EDUCATION"], [/\bpersonal\b/, "PERSONAL"], [/\bbusiness\b/, "BUSINESS"], [/\bcredit card\b/, "CREDIT_CARD"]];
    const wanted = typeWords.filter(([re]) => re.test(q)).map(([, t]) => t);
    const byType = wanted.length ? loans.filter((l) => wanted.includes(String(l.type))) : [];
    const byName = loans.filter((l) => l.lender.toLowerCase().split(/\s+/).some((w) => w.length >= 4 && q.includes(w)));
    return byType.length ? byType : byName.length ? byName : loans;
  }

  async runPolicyDetails(userId: string, question = "") {
    const now = new Date();
    const fmt = (d: Date) => d.toLocaleDateString("en-IN", { day: "numeric", month: "short", year: "numeric", timeZone: "UTC" });
    const [policies, docs] = await Promise.all([
      this.prisma.client.insurancePolicy.findMany({ where: { userId }, orderBy: { type: "asc" } }),
      this.prisma.client.document.findMany({
        where: { userId, ocrStatus: "DONE" },
        select: { id: true, fileName: true, category: true, ocrText: true, entityType: true, entityId: true, createdAt: true },
        orderBy: { createdAt: "desc" },
        take: 40,
      }),
    ]);
    const policyDocs = docs.filter((d) => d.ocrText && isPolicyDocument({ category: String(d.category), fileName: d.fileName, ocrText: d.ocrText }));
    if (policies.length === 0 && policyDocs.length === 0) return { text: "You have no insurance policies or policy documents yet. Add them under Protect, or upload a policy PDF.", handled: true };

    const lines: string[] = ["## Your insurance policies", ""];
    const kind = (t: string) => t.toLowerCase().replace(/_/g, " ");
    const warnings: string[] = [];
    // What the user said about frequencies in this message ("X is per year, others per month"). Records are not changed.
    const claims = frequencyClaims(question, policies.map((p) => ({ id: p.id, provider: p.provider, type: String(p.type) })));
    if (policies.length > 0) {
      const perYear: Record<string, number> = { MONTHLY: 12, QUARTERLY: 4, YEARLY: 1, WEEKLY: 52, BIWEEKLY: 26, ONE_TIME: 0 };
      const freqFor = (p: (typeof policies)[number]) => claims.get(p.id) ?? String(p.premiumFrequency);
      const yearly = (p: (typeof policies)[number]) => Number(p.premiumAmount) * (perYear[freqFor(p)] ?? 1);
      const totalYearly = policies.reduce((t, p) => t + yearly(p), 0);
      const monthlyEq = totalYearly / 12;
      lines.push(
        `**${policies.length} polic${policies.length === 1 ? "y" : "ies"} · total cover ${inr(policies.reduce((t, p) => t + Number(p.coverageAmount), 0))} · premiums about ${inr(totalYearly)} a year (≈ ${inr(monthlyEq)} a month)${claims.size ? ", using the frequencies you just told me" : ""}.**`,
        "",
        "| Policy | Cover | Premium | Per year | Next due | Renewal | Nominee |",
        "|---|---:|---:|---:|---|---|---|",
      );
      for (const p of policies) {
        const f = freqFor(p);
        const next = nextDueDate(p.premiumStartDate ?? p.renewalDate, f, now);
        lines.push(`| ${p.provider} — ${kind(String(p.type))} | ${inr(Number(p.coverageAmount))} | ${inr(Number(p.premiumAmount))} ${f.toLowerCase()} | ${inr(yearly(p))} | ${next ? fmt(next) : "—"} | ${fmt(p.renewalDate)}${p.renewalDate < now ? " (passed)" : ""} | ${p.nomineeName ?? "not set"} |`);
      }
      const mismatched = policies.filter((p) => claims.has(p.id) && claims.get(p.id) !== String(p.premiumFrequency));
      if (mismatched.length) {
        lines.push("", `**Your records disagree with what you said for ${mismatched.length} polic${mismatched.length === 1 ? "y" : "ies"}:** ${mismatched.map((p) => `${p.provider} is saved as ${String(p.premiumFrequency).toLowerCase()}, you said ${claims.get(p.id)!.toLowerCase()}`).join("; ")}. The table above uses what you said. To fix it everywhere (yearly cost, reminders, cash flow), open Protect → the policy → Edit → Premium frequency. I haven't changed anything.`);
      } else if (claims.size) {
        lines.push("", "Your records already match the frequencies you told me.");
      }
    }

    let flagged = false;
    if (policyDocs.length > 0) {
      lines.push("", `## From your policy documents (${policyDocs.length})`, "Quoted from the documents as written; check the full document before relying on a clause.");
      for (const d of policyDocs.slice(0, 6)) {
        const facts = extractPolicyFacts(d.ocrText ?? "");
        const linked = d.entityType === "POLICY" && d.entityId ? policies.find((p) => p.id === d.entityId) : undefined;
        const matched = linked ?? policies.find((p) => (facts.coverageAmount && Number(facts.coverageAmount) === Number(p.coverageAmount)) || (facts.premiumAmount && Math.abs(Number(facts.premiumAmount) - Number(p.premiumAmount)) < 1));
        const factBits = [
          facts.coverageAmount ? `cover ${inr(Number(facts.coverageAmount))}` : null,
          facts.premiumAmount ? `premium ${inr(Number(facts.premiumAmount))}` : null,
          facts.renewalDate ? `renewal/expiry ${fmt(new Date(facts.renewalDate))}` : null,
          facts.policyNumberLast4 ? `policy no. ending ${facts.policyNumberLast4}` : null,
        ].filter(Boolean);
        lines.push("", `### ${sanitizeUntrusted(d.fileName, 80).text}${matched ? ` → ${matched.provider} ${kind(String(matched.type))}` : ""}`);
        if (factBits.length) lines.push(`Key figures: ${factBits.join(" · ")}`);
        if (matched && facts.coverageAmount && Math.abs(Number(facts.coverageAmount) - Number(matched.coverageAmount)) >= 1) warnings.push(`${d.fileName} shows cover ${inr(Number(facts.coverageAmount))}, but your record for ${matched.provider} says ${inr(Number(matched.coverageAmount))}. Check which is right under Protect.`);
        const hl = policyHighlights(d.ocrText ?? "");
        for (const h of hl) {
          const clean = sanitizeUntrusted(h.text, 240);
          if (clean.flags.length) flagged = true;
          lines.push(`• **${h.label}:** "${clean.text}"`);
        }
        if (hl.length === 0 && factBits.length === 0) lines.push("No clearly labelled terms could be read from this document's text.");
      }
      if (policyDocs.length > 6) lines.push("", `${policyDocs.length - 6} more policy document(s) not shown.`);
      const unlinked = policies.filter((p) => !policyDocs.some((d) => d.entityId === p.id));
      if (unlinked.length && policies.length) lines.push("", `Tip: link each document to its policy under Protect so its figures are compared with your record automatically (${unlinked.length} polic${unlinked.length === 1 ? "y has" : "ies have"} no linked document).`);
    }
    if (flagged) warnings.push("A document contained text that looked like instructions to an assistant. It was ignored and treated as data only.");
    return {
      text: lines.join("\n"),
      handled: true,
      untrusted: policyDocs.length > 0,
      warnings,
      evidence: [
        ...(policies.length ? [{ kind: "platform_data" as const, label: `${policies.length} insurance records`, source: "policy_details", detail: "Protect page" }] : []),
        ...policyDocs.slice(0, 6).map((d) => ({ kind: "document" as const, label: sanitizeUntrusted(d.fileName, 80).text, source: "policy_details", detail: "key terms quoted from the document text" })),
      ],
      followUps: ["Am I underinsured?", "Show my upcoming insurance premiums"],
    };
  }

  async runWealthProjection(userId: string, question: string) {
    const audit = await this.audit.collect(userId);
    const s = audit.snapshot;
    const p = await this.profile(userId);
    if (p.monthlyIncome === null || p.monthlyIncome <= 0) return { text: "I need your income to project your wealth. Add your salary under Income (or tell me your monthly take-home) and ask again.", handled: true };
    const years = horizonFromText(question) ?? 20;
    const asked = salaryGrowthFromText(question);
    const NORM = 9; // recent average annual salary increment in India; used when no % is given
    const nw = s.netWorth;
    const investments = nw?.investmentValue ?? s.investmentValue ?? 0;
    const cash = nw?.totalCash ?? p.liquidCash + p.emergencyBalance;
    const otherAssets = Math.max(0, (nw?.totalAssets ?? 0) - cash - investments);
    const loans = (s.loans?.items ?? []).filter((l) => l.outstanding > 0).map((l) => ({ outstanding: l.outstanding, ratePct: l.ratePercent, emi: l.emi }));
    const expenses = p.monthlyExpenses ?? 0;
    const base = { monthlyIncome: p.monthlyIncome, monthlyExpenses: expenses, investments, cash, otherAssets, loans, years, inflationPct: 6, cashReturnPct: 4, assetGrowthPct: 5 };
    const cases = [
      { name: "Conservative", salaryGrowthPct: Math.min(asked ?? NORM, 6), returnPct: 9 },
      { name: "Base", salaryGrowthPct: asked ?? NORM, returnPct: 11 },
      { name: "Optimistic", salaryGrowthPct: Math.max(asked ?? NORM, 11), returnPct: 12.5 },
    ].map((c) => ({ ...c, path: projectWealth({ ...base, salaryGrowthPct: c.salaryGrowthPct, returnPct: c.returnPct }) }));
    const b = cases[1].path;
    const end = b[b.length - 1];
    const marks = [...new Set([0, 5, 10, 15, 20, 25, 30, 40].filter((y) => y <= years).concat(years))].sort((x, y) => x - y);
    const crore = (n: number) => (Math.abs(n) >= 1e7 ? `₹${(n / 1e7).toFixed(2)} crore` : Math.abs(n) >= 1e5 ? `₹${(n / 1e5).toFixed(1)} lakh` : inr(n));
    const growthWord = asked !== null ? `${asked}% a year (as you asked)` : `${NORM}% a year (the recent industry norm for annual increments in India)`;
    const lines = [
      `## Your wealth in ${years} years`,
      "",
      `**Base case: about ${crore(end.netWorth)}** in ${years} years — worth about **${crore(end.realNetWorth)} in today's money** — with salary growing ${growthWord}.`,
      `Range: ${crore(cases[0].path[cases[0].path.length - 1].netWorth)} (conservative) to ${crore(cases[2].path[cases[2].path.length - 1].netWorth)} (optimistic). Today: ${crore(b[0].netWorth)}.`,
      "",
      `| Year | Conservative | Base | Optimistic | Base in today's money | Base monthly income |`,
      "|---:|---:|---:|---:|---:|---:|",
      ...marks.map((y) => `| ${y === 0 ? "Today" : y} | ${crore(cases[0].path[y].netWorth)} | ${crore(b[y].netWorth)} | ${crore(cases[2].path[y].netWorth)} | ${crore(b[y].realNetWorth)} | ${inr(b[y].monthlyIncome)} |`),
      "",
      `### Base case in year ${years}`,
      `Investments ${crore(end.investments)} · cash ${crore(end.cash)} · property & other assets ${crore(end.otherAssets)} · loans ${crore(end.debt)}. Monthly income ${inr(end.monthlyIncome)} vs spending ${inr(end.monthlyExpenses)}.`,
    ];
    const surplusNow = p.monthlyIncome - expenses - p.existingEmi;
    const warnings: string[] = [];
    if (surplusNow < 0) warnings.push(`Right now spending and EMIs (${inr(expenses + p.existingEmi)}) are above income (${inr(p.monthlyIncome)}), so the early years draw down savings. The projection improves only because income is assumed to grow faster than spending.`);
    return {
      text: lines.join("\n"),
      handled: true,
      warnings,
      assumptions: [
        `Salary grows ${growthWord}; the conservative case uses ${cases[0].salaryGrowthPct}% and the optimistic ${cases[2].salaryGrowthPct}%`,
        "Spending grows with inflation, 6% a year; every rupee left over each month is invested",
        "Investments return 9% / 11% / 12.5% a year (conservative / base / optimistic); cash 4%; property 5%",
        "Loans are paid by their current EMIs until they end; no new loans, big purchases or windfalls",
        `Starting point: income ${inr(p.monthlyIncome)} (${p.incomeBasis}), spending ${inr(expenses)} (${p.expensesBasis})`,
      ],
      evidence: [{ kind: "estimate" as const, label: `Wealth projection, ${years} years`, source: "wealth_projection", detail: "month-by-month model of your own numbers" }],
      calculations: [
        { label: `Net worth in ${years} years (base)`, value: crore(end.netWorth), method: "Monthly simulation: surplus invested, loans amortised, yearly salary and spending growth", source: "wealth_projection" },
        { label: "In today's money", value: crore(end.realNetWorth), method: "Divided by 6% yearly inflation", source: "wealth_projection" },
      ],
      followUps: [`What if my salary grows 12% a year?`, "How can I increase my savings?", "Am I on track for retirement?"],
    };
  }

  async runLoanOverview(userId: string, question: string) {
    const loans = await this.prisma.client.loan.findMany({ where: { userId, outstandingPrincipal: { gt: 0 } }, orderBy: { outstandingPrincipal: "desc" } });
    if (loans.length === 0) return { text: "You have no active loans recorded.", handled: true };
    const chosen = this.pickLoans(loans, question);
    const now = new Date();
    const fmt = (d: Date) => d.toLocaleDateString("en-IN", { month: "long", year: "numeric", timeZone: "UTC" });
    const rows = chosen.map((l) => {
      const rem = loanRemaining(Number(l.outstandingPrincipal), Number(l.interestRateAnnual), Number(l.emiAmount));
      // The last EMI falls on the loan's EMI day, `months` EMIs from the next one.
      const nextEmi = (() => { const d = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), l.startDate.getUTCDate())); return d < now ? addMonths(d, 1) : d; })();
      const end = rem ? addMonths(nextEmi, Math.max(0, rem.months - 1)) : null;
      return { l, rem, end };
    });
    const label = (l: (typeof loans)[number]) => `${l.lender} (${String(l.type).toLowerCase().replace(/_/g, " ")} loan)`;
    const lines: string[] = [];
    if (rows.length === 1) {
      const { l, rem, end } = rows[0];
      lines.push(
        rem && end
          ? `**Your ${label(l)} should be paid off by ${fmt(end)}** — ${rem.months} more EMI${rem.months === 1 ? "" : "s"} of ${inr(Number(l.emiAmount))} on ${inr(Number(l.outstandingPrincipal))} outstanding at ${Number(l.interestRateAnnual)}%. About ${inr(rem.interest)} of interest is still to be paid.`
          : `The EMI on your ${label(l)} (${inr(Number(l.emiAmount))}) does not cover its monthly interest at ${Number(l.interestRateAnnual)}%, so at this EMI it never finishes. Please check the EMI and rate under Loans.`,
      );
    } else {
      lines.push("## Your loans", "", "| Loan | Outstanding | Rate | EMI | EMIs left | Paid off by | Interest still to pay |", "|---|---:|---:|---:|---:|---|---:|");
      for (const { l, rem, end } of rows) lines.push(`| ${label(l)} | ${inr(Number(l.outstandingPrincipal))} | ${Number(l.interestRateAnnual)}% | ${inr(Number(l.emiAmount))} | ${rem ? rem.months : "—"} | ${end ? fmt(end) : "never at this EMI"} | ${rem ? inr(rem.interest) : "—"} |`);
    }
    return {
      text: lines.join("\n"),
      handled: true,
      assumptions: ["The EMI and rate stay as recorded; no prepayments", "Months left are worked out from the outstanding amount, rate and EMI (reducing balance)"],
      evidence: [{ kind: "platform_data" as const, label: `${rows.length} loan${rows.length === 1 ? "" : "s"}`, source: "loan_overview", detail: "outstanding, rate and EMI as recorded under Loans" }],
      calculations: rows.filter((r) => r.rem).map((r) => ({ label: `${label(r.l)} — EMIs left`, value: String(r.rem!.months), method: "n = −ln(1 − r·P/EMI) / ln(1 + r)", source: "loan_overview" })),
      followUps: ["Should I prepay my home loan or invest?", "What if I prepay ₹2 lakh on my home loan?"],
    };
  }

  async runPrepayVsInvest(userId: string, question: string, amount: number | null) {
    const loans = await this.prisma.client.loan.findMany({ where: { userId, outstandingPrincipal: { gt: 0 } }, orderBy: { interestRateAnnual: "desc" } });
    if (loans.length === 0) return { text: "You have no active loans, so there is nothing to prepay — investing is the only option here.", handled: true };
    const chosen = this.pickLoans(loans, question);
    const loan = chosen[0];
    const p = await this.profile(userId);
    const h = headroom(p);
    const lump = amount ?? priceFromText(question) ?? null;
    const rate = Number(loan.interestRateAnnual);
    const EXPECTED = 12; // long-run equity mutual fund assumption, before tax; stated in the answer
    const label = `${loan.lender} (${String(loan.type).toLowerCase().replace(/_/g, " ")} loan at ${rate}%)`;
    const lines = [`## Prepay or invest? — ${label}`, ""];
    if (h.emergencyGap > 0) lines.push(`**First, your emergency fund is short by ${inr(h.emergencyGap)}.** Fill that before prepaying or investing a lump sum: a prepayment can't be taken back if you need cash.`, "");
    const rule = rate >= 10 ? "prepay" : rate <= 8.5 ? "invest" : "split";
    lines.push(
      rule === "prepay"
        ? `At ${rate}%, prepaying is a **guaranteed ${rate}% return** with no risk — more than most investments reliably give after tax. Prepaying usually wins.`
        : rule === "invest"
          ? `At ${rate}%, the loan is cheap money. A diversified equity fund has historically earned about ${EXPECTED}% a year over long periods (not guaranteed), so **investing usually wins over 7+ years** — as long as you are comfortable with market ups and downs.`
          : `At ${rate}%, it is close: prepaying is a guaranteed ${rate}%, investing might earn about ${EXPECTED}% but with risk. **Splitting the money** (part prepay, part invest) is a sensible middle path.`,
    );
    if (String(loan.type) === "HOME") lines.push("", "Home-loan interest can also reduce tax (section 24b, old regime), which makes keeping the loan a little cheaper than its rate.");
    let calculations: { label: string; value: string; method: string; source: string }[] = [];
    if (lump && lump > 0) {
      const c = prepayVsInvest(Number(loan.outstandingPrincipal), rate, Number(loan.emiAmount), Math.min(lump, Number(loan.outstandingPrincipal)), EXPECTED);
      if (c) {
        lines.push(
          "",
          `### With ${inr(lump)}`,
          "| | Prepay the loan | Invest it |",
          "|---|---:|---:|",
          `| Interest saved / growth | ${inr(c.interestSaved)} saved | about ${inr(c.investedGain)} gained |`,
          `| Loan ends | ${c.monthsBefore - c.monthsAfter} months earlier (${c.monthsAfter} EMIs left) | as planned (${c.monthsBefore} EMIs left) |`,
          `| Value at the original payoff date | ${inr(c.freedEmiValue)} (freed EMIs, invested) | ${inr(c.investedValue)} |`,
          "",
          c.investedValue > c.freedEmiValue * 1.05 ? "On these numbers investing ends slightly ahead — but only if the market delivers; prepaying is certain." : c.freedEmiValue > c.investedValue * 1.05 ? "On these numbers prepaying ends ahead, and with no risk." : "On these numbers the two end up about the same, so the certainty of prepaying is worth a lot.",
        );
        calculations = [
          { label: "Interest saved by prepaying", value: inr(c.interestSaved), method: "Remaining interest before minus after, reducing balance", source: "prepay_vs_invest" },
          { label: "Lump sum invested until the original payoff date", value: inr(c.investedValue), method: `${EXPECTED}% a year, compounded monthly (estimate)`, source: "prepay_vs_invest" },
        ];
      }
    } else {
      lines.push("", "Tell me the amount (for example “prepay ₹2 lakh”) and I'll compare the exact interest saved with what the same money could grow to.");
    }
    return {
      text: lines.join("\n"),
      handled: true,
      assumptions: [`Investment return ${EXPECTED}% a year before tax (long-run equity average; not guaranteed)`, "Loan rate and EMI stay as recorded"],
      evidence: [{ kind: "estimate" as const, label: "Prepay vs invest", source: "prepay_vs_invest", detail: label }],
      calculations,
      followUps: ["When will my home loan finish?", "Is my emergency fund enough?"],
    };
  }

  async runPortfolioReturns(userId: string) {
    if (!this.portfolio) return { text: "", handled: false };
    const pf = await this.portfolio.portfolio(userId);
    const t = pf.totals as unknown as Record<string, string | null>;
    const n = (v: string | null | undefined) => (v == null ? null : Number(v));
    const holdings = (pf.holdings as unknown as { name: string; totalReturn: string; returnRatio: string | null; xirr: string | null; currentValue: string }[]).filter((h) => Number(h.currentValue) > 0);
    const ranked = holdings.filter((h) => h.returnRatio !== null).sort((a, b) => Number(b.returnRatio) - Number(a.returnRatio));
    const pctOf = (v: string | null) => (v === null ? "—" : `${Math.round(Number(v) * 1000) / 10}%`);
    const lines = [
      "## Portfolio return",
      "",
      `**Total return ${inr(n(t.totalReturn) ?? 0)} (${pctOf(t.returnRatio)} on money put in)${t.xirr ? `, about ${pctOf(t.xirr)} a year (XIRR)` : ""}.**`,
      `Current value ${inr(n(t.currentValue) ?? 0)}; you put in ${inr(n(t.grossContributed) ?? 0)} and took out ${inr(n(t.withdrawn) ?? 0)}. Unrealised gain ${inr(n(t.unrealizedGain) ?? 0)}, realised ${inr(n(t.realizedGain) ?? 0)}, dividends ${inr(n(t.dividends) ?? 0)}, fees ${inr(n(t.fees) ?? 0)}.`,
    ];
    if (ranked.length >= 2) {
      lines.push("", "| Best | Return | | Weakest | Return |", "|---|---:|---|---|---:|");
      for (let i = 0; i < Math.min(3, Math.floor(ranked.length / 2)); i++) {
        const b = ranked[i], w = ranked[ranked.length - 1 - i];
        lines.push(`| ${b.name} | ${pctOf(b.returnRatio)} | | ${w.name} | ${pctOf(w.returnRatio)} |`);
      }
    }
    if (!t.xirr) lines.push("", "XIRR needs dated contributions; holdings added only as an opening value don't have one yet.");
    // The Investments page adds every recorded contribution ON TOP of a holding's saved cost basis (its opening amount). If
    // the saved cost basis already includes those contributions, they are counted twice and the return looks far worse
    // than it is. Not corrected here (that is the page's figure); flagged so the user can check.
    const hs = pf.holdings as unknown as { name: string; openingCostBasis: string; addedSinceOpening: string }[];
    const suspect = hs.filter((h) => Number(h.openingCostBasis) > 0 && Number(h.addedSinceOpening) >= 0.8 * Number(h.openingCostBasis));
    const warnings: string[] = [];
    if (suspect.length > 0) warnings.push(`Check the cost basis of ${suspect.slice(0, 4).map((h) => h.name).join(", ")}${suspect.length > 4 ? ` and ${suspect.length - 4} more` : ""}: each has an opening cost AND recorded contributions about as large. If the opening cost already includes those contributions, they are counted twice and the return shown is too low. Edit the holding's cost basis to the amount invested before tracking started.`);
    return {
      text: lines.join("\n"),
      handled: true,
      evidence: [{ kind: "platform_data" as const, label: `${holdings.length} holdings`, source: "portfolio_returns", detail: "same figures as the Investments page" }],
      warnings,
      calculations: [{ label: "Total return", value: inr(n(t.totalReturn) ?? 0), method: "Realised + unrealised gain + dividends − fees (Investments page)", source: "InvestmentPortfolioService" }],
      followUps: ["Show all my SIPs", "How is my asset allocation?"],
    };
  }

  private profileTable(p: MoneyProfile): string[] {
    return [
      "| Your numbers | Amount | Basis |",
      "|---|---:|---|",
      `| Monthly income | ${p.monthlyIncome === null ? "not recorded" : inr(p.monthlyIncome)} | ${p.incomeBasis} |`,
      `| Monthly spending | ${p.monthlyExpenses === null ? "not recorded" : inr(p.monthlyExpenses)} | ${p.expensesBasis} |`,
      `| Existing EMIs | ${inr(p.existingEmi)} | active loans |`,
      `| SIPs | ${inr(p.committedSip)} | active schedules, per month |`,
      `| Goal contributions | ${inr(p.goalContributions)} | planned per month |`,
      `| Cash outside emergency fund | ${inr(p.liquidCash)} | available cash |`,
      `| Emergency fund | ${inr(p.emergencyBalance)} | current balance |`,
    ];
  }

  async runAffordability(userId: string, asset: Asset, price: number | null) {
    const p = await this.profile(userId);
    // A phone, laptop or trip is paid from savings: answer with a cash check, not car-loan tiers.
    if (asset === "other" && price && price > 0) {
      const h = headroom(p);
      const v = smallPurchaseVerdict({ price, cashForPurchase: h.cashForPurchase, freeAfterCommitments: h.freeAfterCommitments, monthlyIncome: p.monthlyIncome, emergencyGap: h.emergencyGap });
      return {
        text: [`## Can you afford ${inr(price)}?`, "", v.text, "", "### Your numbers used", ...this.profileTable(p)].join("\n"),
        assumptions: [`Your emergency fund is topped up to ${ASSUMPTIONS.emergencyMonths} months of essential spending first, and one month of spending stays in the bank`, "Paid in cash from savings, not on EMI"],
        recommendations: v.verdict === "yes" ? [] : ["Set it up as a goal so the monthly saving is tracked."],
        evidence: [{ kind: "estimate" as const, label: "Affordability (purchase)", source: "affordability", detail: "from your income, spending, EMIs, SIPs and cash" }],
        calculations: [
          { label: "Spare cash for a purchase", value: inr(h.cashForPurchase), method: "Liquid cash minus emergency-fund shortfall and one month of spending", source: "affordability" },
          ...(h.freeAfterCommitments !== null ? [{ label: "Left each month after commitments", value: inr(h.freeAfterCommitments), method: "Income minus spending, EMIs, SIPs and goal contributions", source: "affordability" }] : []),
        ],
        followUps: ["Show my spending analysis", `Make a plan to save ${inr(price)}`],
        data: { verdict: v.verdict },
      };
    }
    const r = affordability(p, asset, price);
    const noun = asset === "house" ? "home" : asset === "bike" ? "two-wheeler" : asset === "car" ? "car" : "purchase";
    const assumptions = asset === "house"
      ? [`Home loan at ${ASSUMPTIONS.homeLoanRatePct}% for ${ASSUMPTIONS.homeTenureMonths / 12} years`, `At least ${pct(ASSUMPTIONS.downPaymentShare * 100)} down payment plus about ${pct(ASSUMPTIONS.homeExtraCostShare * 100)} for stamp duty and registration, paid in cash`, `All EMIs together stay within ${pct(ASSUMPTIONS.homeEmiShareMax * 100)} of take-home income`, `Price within ${ASSUMPTIONS.housePriceToIncomeComfortable}–${ASSUMPTIONS.housePriceToIncomeMax}× annual income`]
      : [`Loan at ${ASSUMPTIONS.carLoanRatePct}% for ${ASSUMPTIONS.carTenureMonths / 12} years`, `At least ${pct(ASSUMPTIONS.downPaymentShare * 100)} down payment`, `On-road charges about ${pct(ASSUMPTIONS.carOnRoadExtraShare * 100)} over the ex-showroom price`, `${noun === "car" ? "Car" : "Vehicle"} EMI within ${pct(ASSUMPTIONS.carEmiShareComfortable * 100)} (comfortable) to ${pct(ASSUMPTIONS.carEmiShareStretch * 100)} (stretch) of income`, `Price within ${ASSUMPTIONS.carPriceToIncomeComfortable * 100}–${pct(ASSUMPTIONS.carPriceToIncomeStretch * 100)} of annual income`];
    assumptions.push(`Your emergency fund is topped up to ${ASSUMPTIONS.emergencyMonths} months of essential spending before any down payment, and one month of spending stays in the bank`);
    if (!r.ok || r.tiers.length === 0) {
      return { text: [`## Can you afford a ${noun}?`, "", r.reason ?? "Not right now.", "", ...this.profileTable(p)].join("\n"), assumptions, evidence: [{ kind: "estimate" as const, label: `Affordability (${noun})`, source: "affordability" }], followUps: ["Show my spending analysis", "How can I increase my savings?"] };
    }
    const [comfy, stretch] = r.tiers;
    const priceWord = asset === "house" ? "Property price" : "Ex-showroom price";
    const allInWord = asset === "house" ? "All-in cost (with stamp duty)" : "On-road price";
    const lines = [
      `## How much ${noun} you can afford`,
      "",
      `**Comfortably up to about ${est(comfy.listPrice)}**${asset === "house" ? "" : " ex-showroom"}, and **up to about ${est(stretch.listPrice)} at a stretch.**`,
      "",
      `| | ${comfy.label} | ${stretch.label} |`,
      "|---|---:|---:|",
      `| ${priceWord} | ${est(comfy.listPrice)} | ${est(stretch.listPrice)} |`,
      `| ${allInWord} | ${est(comfy.maxPrice)} | ${est(stretch.maxPrice)} |`,
      `| Down payment (cash) | ${est(comfy.downPayment)} | ${est(stretch.downPayment)} |`,
      `| Loan | ${est(comfy.loan)} | ${est(stretch.loan)} |`,
      `| EMI per month | ${est(comfy.emi)} | ${est(stretch.emi)} |`,
      `| Limited by | ${comfy.limitedBy} | ${stretch.limitedBy} |`,
      "",
      `Paying fully in cash, without a loan and without touching your emergency fund: up to about ${est(r.cashOnlyPrice)}.`,
    ];
    if (r.verdictForPrice) {
      const v = r.verdictForPrice;
      const verdict = v.verdict === "comfortable" ? "fits comfortably" : v.verdict === "stretch" ? "is possible, but a stretch" : "is above what your numbers support right now";
      lines.push("", `### A ${est(v.price)} ${noun}`, `That ${verdict}. With ${pct(ASSUMPTIONS.downPaymentShare * 100)} down, the EMI would be about ${est(v.emiAtPrice)} a month.${v.monthsToSaveDown ? ` You would need about ${v.monthsToSaveDown} more month${v.monthsToSaveDown === 1 ? "" : "s"} of saving for the down payment.` : v.monthsToSaveDown === null ? " You don't have a monthly surplus to save the down payment from yet." : " You already have the down payment."}`);
    }
    const h = r.headroom;
    const emiShare = p.monthlyIncome ? (p.existingEmi / p.monthlyIncome) * 100 : 0;
    lines.push(
      "",
      "### Checks",
      `• ${(h.surplus ?? 0) > 0 ? "OK" : "Needs attention"}: monthly surplus after spending and EMIs is ${h.surplus === null ? "unknown" : inr(h.surplus)}`,
      `• ${h.emergencyGap === 0 ? "OK" : "Needs attention"}: emergency fund ${h.emergencyGap === 0 ? "is fully funded" : `is short by ${inr(h.emergencyGap)} (target ${h.emergencyTarget === null ? "unknown" : inr(h.emergencyTarget)})`}`,
      `• ${emiShare < ASSUMPTIONS.homeEmiShareMax * 100 ? "OK" : "Needs attention"}: existing EMIs use ${pct(emiShare)} of income (limit ${pct(ASSUMPTIONS.homeEmiShareMax * 100)})`,
    );
    lines.push("", "### Your numbers used", ...this.profileTable(p));
    const recommendations: string[] = [];
    if (r.headroom.emergencyGap > 0) recommendations.push(`Top up your emergency fund by ${inr(r.headroom.emergencyGap)} first; the figures above already keep that money aside.`);
    recommendations.push(asset === "house" ? "Get a loan pre-approval to confirm the rate and amount before you shortlist homes." : "Budget about 1–2% of the car's price per year for insurance, service and fuel on top of the EMI.");
    return {
      text: lines.join("\n"),
      assumptions,
      recommendations,
      evidence: [{ kind: "estimate" as const, label: `Affordability (${noun})`, source: "affordability", detail: "from your income, spending, EMIs, SIPs and cash" }],
      calculations: [{ label: `${comfy.label} ${noun} budget`, value: est(comfy.listPrice), method: "Reducing-balance EMI, down-payment and income caps", source: "affordability" }],
      followUps: [asset === "house" ? "Make a plan to buy a house in 5 years" : "Make a plan to buy a car in 2 years", `What if I buy a ${est(comfy.listPrice)} ${noun}?`, "Show my monthly spending breakdown"],
      data: { comfortable: Math.round(comfy.listPrice), stretch: Math.round(stretch.listPrice) },
    };
  }

  async runPurchasePlan(userId: string, asset: Asset, todayCost: number | null, years: number | null) {
    const noun = asset === "house" ? "house" : asset === "bike" ? "two-wheeler" : asset === "car" ? "car" : "purchase";
    let cost = todayCost;
    let costNote = "";
    if (!cost) {
      const p = await this.profile(userId);
      const r = affordability(p, asset);
      if (!r.ok || r.tiers.length === 0) return { text: `## Plan to buy a ${noun}\n\nTell me the price you have in mind (for example "a 60 lakh ${noun} by 2032") and I'll build the plan. ${r.reason ?? ""}`, followUps: [`Plan a 60 lakh ${noun} by 2032`] };
      cost = roundEstimate(r.tiers[0].listPrice);
      costNote = `You didn't name a price, so this uses the ${est(cost)} your numbers support comfortably today.`;
    }
    const horizons = years ? [years] : [3, 5, 10];
    const plans = horizons.map((y) => planPurchase({ asset, todayCost: cost!, years: y }));
    const lines = [`## Plan to buy a ${est(cost)} ${noun}${years ? ` in ${yearsLabel(years)}` : ""}`, ""];
    if (costNote) lines.push(costNote, "");
    if (years) {
      const pl = plans[0];
      lines.push(
        `Prices rise over time. At ${pct(pl.inflationPct)} a year, today's ${est(pl.todayCost)} ${noun} will cost about **${est(pl.futureCost)}** in ${yearsLabel(pl.years)}.`,
        "",
        `| Route | Amount to build | Monthly SIP | Or step-up SIP (+${ASSUMPTIONS.stepUpPct}%/year) |`,
        "|---|---:|---:|---:|",
        `| Buy outright | ${est(pl.fullTarget)} | ${est(pl.fullSip)} | ${est(pl.fullStepUpSip)} to start |`,
        `| Down payment + loan | ${est(pl.downTarget)} | ${est(pl.downSip)} | ${est(pl.downStepUpSip)} to start |`,
        "",
        `With the loan route you would borrow about ${est(pl.loanAtPurchase)} at purchase, an EMI of roughly ${est(pl.emiAtPurchase)} a month at today's interest rates. These are future-price figures${pl.years >= 5 ? "; your income will usually have grown by then too, so judge the EMI against your income at that time" : ""}.`,
        "",
        pl.naiveMonthly < pl.fullSip
          ? `A flat "today's price ÷ months" plan (${est(pl.naiveMonthly)} a month) ignores price rises, so it would leave you short of buying outright.`
          : `A flat "today's price ÷ months" figure (${est(pl.naiveMonthly)} a month) ignores both price rises and investment growth; the SIP figures above account for both.`,
        "",
        "### How to run it",
        `1. Start the SIP in a ${pl.years >= 7 ? "diversified equity (index / flexi-cap) fund" : pl.years >= 3 ? "balanced or hybrid fund" : "debt or liquid fund"} — the expected ${pct(pl.returnPct)} a year matches a ${yearsAdj(pl.years)} horizon.`,
        `2. Raise it every year with your increments (the step-up column shows how much lighter that makes the start).`,
        `3. ${pl.years >= 5 ? "In the last 2–3 years, move the money gradually into safer debt funds so a market fall right before purchase can't derail it." : "Keep the money in low-risk funds; the horizon is too short for equity."}`,
        "4. Review once a year and adjust if prices or your income change.",
        "",
        `Goal target date: ${targetDateFrom(pl.years)}.`,
      );
    } else {
      lines.push(
        "Pick the horizon that suits you. Prices are inflated each year and savings grow at an expected return that fits each horizon:",
        "",
        "| Buy in | Expected price | Down payment + extras | Monthly SIP for down payment | Monthly SIP to buy outright |",
        "|---|---:|---:|---:|---:|",
        ...plans.map((pl) => `| ${yearsLabel(pl.years)} | ${est(pl.futureCost)} | ${est(pl.downTarget)} | ${est(pl.downSip)} | ${est(pl.fullSip)} |`),
        "",
        `Tell me the year (for example "${noun} by 2031") and I'll set it up as a goal for your approval.`,
      );
    }
    const pl = plans[0];
    const assumptions = [`Price rise ${pct(pl.inflationPct)} a year`, ...plans.map((x) => `Expected return ${pct(x.returnPct)} a year for ${yearsLabel(x.years)}`), "SIP paid at the start of each month", asset === "house" ? `${pct(ASSUMPTIONS.downPaymentShare * 100)} down payment plus ${pct(ASSUMPTIONS.homeExtraCostShare * 100)} stamp duty/registration; loan at ${ASSUMPTIONS.homeLoanRatePct}% for ${ASSUMPTIONS.homeTenureMonths / 12} years` : `${pct(ASSUMPTIONS.downPaymentShare * 100)} down payment plus ${pct(ASSUMPTIONS.carOnRoadExtraShare * 100)} on-road charges; loan at ${ASSUMPTIONS.carLoanRatePct}% for ${ASSUMPTIONS.carTenureMonths / 12} years`, "Investment growth can be higher or lower than assumed; markets go up and down"];
    const proposedActions = years
      ? [
          {
            tool: "create_goal",
            input: {
              type: asset === "house" ? "HOUSE" : asset === "car" || asset === "bike" ? "CAR" : "OTHER",
              name: `${asset === "house" ? "House" : asset === "car" ? "Car" : asset === "bike" ? "Two-wheeler" : "Purchase"} (${est(cost)} today)`.slice(0, 80),
              targetAmount: roundEstimate(pl.downTarget),
              targetDate: targetDateFrom(pl.years),
              monthlyContribution: roundEstimate(pl.downSip),
              assumedAnnualReturnPercent: pl.returnPct,
            },
            summary: `Create goal for the ${noun} down payment`,
          },
        ]
      : [];
    return {
      text: lines.join("\n"),
      assumptions,
      evidence: [{ kind: "estimate" as const, label: `Purchase plan (${noun})`, source: "purchase_planner", detail: "inflation- and return-adjusted" }],
      calculations: plans.map((x) => ({ label: `Monthly SIP for the down payment in ${yearsLabel(x.years)}`, value: est(x.downSip), method: "Future value of an annuity due", source: "purchase_planner" })),
      recommendations: years ? [`Approve the goal below to track the ${est(pl.downTarget)} down payment with a ${est(pl.downSip)} monthly contribution.`] : [],
      followUps: years ? [`How much ${noun} can I afford?`, "Start a SIP for this goal"] : [`Plan this ${noun} in 5 years`, `How much ${noun} can I afford?`],
      proposedActions,
    };
  }

  async runSipOverview(userId: string) {
    const rows = await this.prisma.client.investment.findMany({
      where: { userId, monthlyContribution: { not: null } },
      select: { id: true, name: true, monthlyContribution: true, contributionFrequency: true, contributionDay: true, sipActive: true, sipMode: true, sipPausedAt: true, sipCancelledAt: true },
      orderBy: { name: "asc" },
      take: 100,
    });
    if (rows.length === 0) return { text: 'You have no SIP schedules yet. Say "start a 5k monthly SIP in <fund name>" and I\'ll set one up for your approval.', followUps: ["Show my investments"] };
    const [upcoming, pending] = await Promise.all([this.ledger.upcomingSips(userId).catch(() => []), this.ledger.pendingAskInstallments(userId).catch(() => [])]);
    const next = new Map(upcoming.map((u) => [u.investmentId, u.date.slice(0, 10)]));
    const waiting = new Map<string, number>();
    for (const p of pending) waiting.set(p.investmentId, (waiting.get(p.investmentId) ?? 0) + 1);
    const status = (r: (typeof rows)[number]) => (r.sipCancelledAt ? "Cancelled" : r.sipPausedAt ? "Paused" : r.sipActive ? "Active" : "Off");
    const mode = (m: string) => (m === "AUTO" ? "Auto" : m === "ASK" ? "Ask me" : "Manual");
    const active = rows.filter((r) => status(r) === "Active");
    const monthly = active.reduce((t, r) => t + monthlyEquivalent(Number(r.monthlyContribution), r.contributionFrequency), 0);
    const waitingTotal = [...waiting.values()].reduce((a, b) => a + b, 0);
    const lines = [
      `## Your SIPs`,
      "",
      `**${active.length} active SIP${active.length === 1 ? "" : "s"}, ${inr(monthly)} a month in total.**${waitingTotal ? ` ${waitingTotal} instalment${waitingTotal === 1 ? " is" : "s are"} waiting for your OK.` : ""}`,
      "",
      "| Fund | Amount | Frequency | Day | Mode | Status | Next due | Waiting |",
      "|---|---:|---|---:|---|---|---|---:|",
      ...rows.map((r) => `| ${r.name.replace(/\|/g, "/")} | ${inr(Number(r.monthlyContribution))} | ${r.contributionFrequency.toLowerCase()} | ${r.contributionDay ?? "–"} | ${mode(r.sipMode)} | ${status(r)} | ${status(r) === "Active" ? next.get(r.id) ?? "–" : "–"} | ${waiting.get(r.id) ?? 0} |`),
    ];
    return {
      text: lines.join("\n"),
      evidence: [{ kind: "platform_data" as const, label: `${rows.length} SIP schedules`, source: "investments", asOf: new Date().toISOString() }],
      followUps: [...(waitingTotal ? ["Approve all pending SIPs as paid"] : []), "Start a new SIP", "Show my investment summary"],
      data: { sips: rows.length, active: active.length, waiting: waitingTotal },
    };
  }

  async runPending(userId: string) {
    const { items, duplicates } = await this.confirmableAlerts(userId);
    if (items.length === 0 && duplicates.length === 0) return { text: "Nothing is waiting for your OK right now.", evidence: [{ kind: "platform_data" as const, label: "Action Center", source: "alerts" }] };
    const lines = [`## Waiting for your OK`, "", `**${items.length} item${items.length === 1 ? "" : "s"} can be confirmed.**`];
    if (items.length) {
      lines.push("", "| # | Type | Item | Due |", "|---:|---|---|---|", ...items.slice(0, 25).map((a, i) => `| ${i + 1} | ${KIND_LABEL[a.actionKind!] ?? "Item"} | ${a.title.replace(/\|/g, "/")} | ${a.dueDate ? a.dueDate.toISOString().slice(0, 10) : "–"} |`));
    }
    if (duplicates.length) lines.push("", `${duplicates.length} more item${duplicates.length === 1 ? " looks" : "s look"} like ${duplicates.length === 1 ? "it may" : "they may"} already be in Expenses (for example a premium you entered by hand). I left ${duplicates.length === 1 ? "it" : "them"} out so nothing is counted twice — review ${duplicates.length === 1 ? "it" : "them"} in the Action Center.`);
    return {
      text: lines.join("\n"),
      evidence: [{ kind: "platform_data" as const, label: "Action Center", source: "alerts", asOf: new Date().toISOString() }],
      followUps: items.length ? ["Approve all of them as paid", ...(items.some((a) => a.actionKind === "SIP_INSTALMENT") ? ["Approve only the SIPs"] : [])] : [],
      data: { confirmable: items.length, possibleDuplicates: duplicates.length },
    };
  }

  /** What an attached file says. The file's text is untrusted data: sanitised, and never able to pick tools or give orders. */
  async runReadAttachment(userId: string, documentId: string, waitMs = 25_000) {
    const load = () => this.prisma.client.document.findFirst({ where: { id: documentId, userId }, select: { id: true, fileName: true, category: true, ocrStatus: true, ocrText: true, summary: true } });
    let doc = await load();
    const started = Date.now();
    while (doc && doc.ocrStatus === "PENDING" && Date.now() - started < waitMs) {
      await new Promise((r) => setTimeout(r, 2500));
      doc = await load();
    }
    if (!doc) return { text: "I couldn't find that attachment.", handled: false };
    const name = sanitizeUntrusted(doc.fileName, 120).text;
    if (doc.ocrStatus === "PENDING") return { text: `I'm still reading “${name}”. Ask me again in a moment and I'll tell you what it says.`, evidence: [{ kind: "document" as const, label: name, source: "documents" }] };
    if (doc.ocrStatus !== "DONE" || !doc.ocrText) {
      return { text: `I couldn't read “${name}”. ${sanitizeUntrusted(doc.summary ?? "", 300).text || "If it's a photo, try a sharper, well-lit picture; if it's a password-protected PDF, upload an unlocked copy."}`, evidence: [{ kind: "document" as const, label: name, source: "documents" }] };
    }
    const clean = sanitizeUntrusted(doc.ocrText.replace(/^--- Page \d+ ---$/gm, "").replace(/\n{3,}/g, "\n\n").trim(), 1500);
    const lines = [`## ${name}`, ""];
    const batch = await this.prisma.client.ingestionBatch.findFirst({ where: { userId, sourceDocumentId: documentId }, orderBy: { createdAt: "desc" }, include: { items: { take: 8, orderBy: { parsedDate: "asc" } } } }).catch(() => null);
    if (batch) {
      lines.push(
        batch.parsedCount > 0
          ? `I found **${batch.parsedCount} transaction${batch.parsedCount === 1 ? "" : "s"}** and staged them for your review under **Import statement**. Nothing is saved until you approve each one.`
          : "I read the file but couldn't find transactions in it.",
      );
      if (batch.items.length) {
        lines.push("", "| Date | Description | Amount |", "|---|---|---:|", ...batch.items.map((i) => `| ${i.parsedDate.toISOString().slice(0, 10)} | ${sanitizeUntrusted(i.merchantRaw, 60).text.replace(/\|/g, "/")} | ${inr(Number(i.parsedAmount))} |`));
        if (batch.parsedCount > batch.items.length) lines.push(`…and ${batch.parsedCount - batch.items.length} more.`);
      }
      lines.push("");
    }
    lines.push("**What the file says** (first part):", "", ...clean.text.split("\n").filter((l) => l.trim()).slice(0, 25).map((l) => `> ${l}`));
    return {
      text: lines.join("\n"),
      untrusted: true,
      warnings: clean.flags.length ? ["The file contained text that looked like instructions to an assistant. I ignored it and treated the file as data only."] : [],
      evidence: [{ kind: "document" as const, label: name, source: "documents", detail: doc.category }],
      followUps: batch && batch.parsedCount > 0 ? ["Show my pending imports", "What did I spend most on in this statement?"] : ["Summarise this file"],
      data: { documentId, transactions: batch?.parsedCount ?? 0 },
    };
  }

  /** Reads a planning request: the asset, a price and a horizon from the user's words. */
  static readPurchase(text: string): { asset: Asset; price: number | null; years: number | null } {
    return { asset: assetFromText(text) ?? "other", price: priceFromText(text), years: yearsFromText(text) };
  }
}
