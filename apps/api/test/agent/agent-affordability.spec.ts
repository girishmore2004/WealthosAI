jest.mock("../../src/prisma/prisma.service", () => ({ PrismaService: class {} }));
jest.mock("../../src/investments/investment-ledger.service", () => ({ InvestmentLedgerService: class {} }));
jest.mock("../../src/alerts/alerts.service", () => ({ AlertsService: class {} }));
jest.mock("../../src/ai/agent/analysis/financial-audit.service", () => ({ FinancialAuditService: class {} }));
jest.mock("../../src/ai/gateway/ai-gateway.service", () => ({ AiGatewayService: class {} }));
jest.mock("../../src/expenses/expenses.service", () => ({ ExpensesService: class {} }));
jest.mock("../../src/insurance/insurance-premium.service", () => ({ InsurancePremiumService: class {} }));
jest.mock("../../src/insurance/insurance-premium-schedule.service", () => ({ InsurancePremiumScheduleService: class {} }));
jest.mock("../../src/receivables/receivables.service", () => ({ ReceivablesService: class {} }));
import {
  MoneyProfile,
  affordability,
  emiFor,
  futureCost,
  loanForEmi,
  planPurchase,
  priceFromText,
  requiredSip,
  requiredStepUpSip,
  stepUpFutureValue,
  yearsFromText,
  monthlyEquivalent,
} from "../../src/ai/agent/analysis/affordability";
import { dayFromText, frequencyFromText, kindsFromText, PlanningToolsService, confirmPendingSchema, createSipSchema } from "../../src/ai/agent/tools/planning-tools.service";
import { ToolRegistryService } from "../../src/ai/agent/tools/tool-registry.service";

// Accuracy of the affordability and purchase-planning maths. Every expected value is checked against an independent
// formula (or by round-tripping), so a regression in the maths fails here before it reaches a user.

const profile = (over: Partial<MoneyProfile> = {}): MoneyProfile => ({
  monthlyIncome: 250000,
  incomeBasis: "this month's income",
  monthlyExpenses: 86308,
  expensesBasis: "average spending",
  existingEmi: 0,
  committedSip: 35500,
  goalContributions: 22500,
  emergencyBalance: 200000,
  essentialMonthly: 50000,
  liquidCash: 1500000,
  ...over,
});

describe("loan and SIP maths", () => {
  it("computes a reducing-balance EMI (₹10 lakh at 9.5% for 4 years ≈ ₹25,123)", () => {
    expect(Math.round(emiFor(1_000_000, 9.5, 48))).toBe(25123);
    expect(emiFor(120_000, 0, 12)).toBe(10_000);
  });
  it("inverts the EMI exactly (loan for an EMI)", () => {
    const emi = emiFor(3_500_000, 8.5, 240);
    expect(loanForEmi(emi, 8.5, 240)).toBeCloseTo(3_500_000, 2);
  });
  it("finds a SIP that actually reaches the target when compounded month by month", () => {
    const sip = requiredSip(10_000_000, 10, 180);
    let fv = 0;
    for (let i = 0; i < 180; i++) fv = (fv + sip) * (1 + 10 / 1200);
    expect(fv).toBeCloseTo(10_000_000, 0);
    expect(requiredSip(1200, 0, 12)).toBe(100);
  });
  it("a step-up SIP starts lower and still reaches the same target", () => {
    const flat = requiredSip(5_000_000, 10, 120);
    const step = requiredStepUpSip(5_000_000, 10, 120, 10);
    expect(step).toBeLessThan(flat);
    expect(stepUpFutureValue(step, 10, 120, 10)).toBeCloseTo(5_000_000, 0);
  });
  it("inflates prices with compounding (₹50 lakh at 6% for 30 years ≈ ₹2.87 crore)", () => {
    expect(Math.round(futureCost(5_000_000, 6, 30))).toBe(28717456);
  });
  it("converts SIP frequencies to a monthly equivalent", () => {
    expect(monthlyEquivalent(1200, "YEARLY")).toBe(100);
    expect(monthlyEquivalent(3000, "QUARTERLY")).toBe(1000);
    expect(monthlyEquivalent(1000, "WEEKLY")).toBeCloseTo(4333.33, 1);
  });
});

describe("purchase plan (live regression: '50 lakh house by 2056' was quoted as a flat ₹4,098/month)", () => {
  const plan = planPurchase({ asset: "house", todayCost: 5_000_000, years: 30 });
  it("plans for the inflated future price, not today's price", () => {
    expect(plan.inflationPct).toBe(6);
    expect(plan.returnPct).toBe(10);
    expect(Math.round(plan.futureCost)).toBe(28717456);
    expect(plan.fullTarget).toBeCloseTo(plan.futureCost * 1.07, 0);
  });
  it("needs a realistic monthly SIP for the full price (≈ ₹13,500) and less for the down payment route", () => {
    expect(Math.round(plan.fullSip / 100) * 100).toBe(13500);
    expect(plan.downSip).toBeLessThan(plan.fullSip);
    expect(plan.downTarget).toBeCloseTo(plan.futureCost * 0.27, 0);
  });
  it("uses safer return assumptions for short horizons", () => {
    expect(planPurchase({ asset: "car", todayCost: 1_000_000, years: 2 }).returnPct).toBe(6.5);
    expect(planPurchase({ asset: "car", todayCost: 1_000_000, years: 5 }).returnPct).toBe(8);
  });
  it("counts savings already set aside", () => {
    const withCorpus = planPurchase({ asset: "house", todayCost: 5_000_000, years: 10, existingCorpus: 500_000 });
    const without = planPurchase({ asset: "house", todayCost: 5_000_000, years: 10 });
    expect(withCorpus.downSip).toBeLessThan(without.downSip);
  });
});

describe("affordability", () => {
  it("refuses to guess without income", () => {
    const r = affordability(profile({ monthlyIncome: null }), "car");
    expect(r.ok).toBe(false);
    expect(r.reason).toMatch(/income/);
  });
  it("caps a car at 35% (comfortable) and 50% (stretch) of annual income", () => {
    const r = affordability(profile(), "car");
    expect(Math.round(r.tiers[0].listPrice)).toBe(1_050_000);
    expect(Math.round(r.tiers[1].listPrice)).toBe(1_500_000);
    expect(r.tiers[0].limitedBy).toMatch(/35% of annual income/);
  });
  it("keeps the emergency-fund shortfall and one month of spending out of the down payment", () => {
    const r = affordability(profile(), "car");
    expect(r.headroom.emergencyGap).toBe(100_000);
    expect(r.headroom.cashForPurchase).toBe(1_500_000 - 100_000 - 86308);
  });
  it("never lets total EMIs exceed 40% of income", () => {
    const r = affordability(profile({ existingEmi: 95_000 }), "house");
    for (const t of r.tiers) expect(t.emi + 95_000).toBeLessThanOrEqual(0.4 * 250_000 + 1);
  });
  it("gives a verdict for a named price", () => {
    expect(affordability(profile(), "car", 900_000).verdictForPrice?.verdict).toBe("comfortable");
    expect(affordability(profile(), "car", 1_200_000).verdictForPrice?.verdict).toBe("stretch");
    expect(affordability(profile(), "car", 5_000_000).verdictForPrice?.verdict).toBe("not_yet");
  });
  it("says 'not now' when there is no surplus and no spare cash", () => {
    const r = affordability(profile({ monthlyIncome: 40_000, monthlyExpenses: 38_000, liquidCash: 20_000, emergencyBalance: 0, essentialMonthly: 30_000, committedSip: 0, goalContributions: 0 }), "car");
    expect(r.ok).toBe(false);
  });
});

describe("reading amounts, horizons and options from the user's words", () => {
  it.each([
    ["Create a plan for 50 lakh house by 2056", 5_000_000],
    ["car under ₹8,00,000", 800_000],
    ["1.2 cr flat", 12_000_000],
    ["Add one sip 5k", 5_000],
    ["by 2056", null],
    ["in 5 years", null],
  ])("%s -> %s", (text, expected) => expect(priceFromText(text as string)).toBe(expected));

  it("turns a target year or horizon into years", () => {
    const now = new Date("2026-12-14T00:00:00Z");
    expect(yearsFromText("house by 2056", now)).toBe(30);
    expect(yearsFromText("car in 2 years", now)).toBe(2);
    expect(yearsFromText("bike in 18 months", now)).toBe(1.5);
    expect(yearsFromText("a house", now)).toBeNull();
  });

  it("narrows bulk approval to the kinds the user named", () => {
    expect(kindsFromText("approve all SIPs")).toEqual(["SIP_INSTALMENT"]);
    expect(kindsFromText("confirm all premiums paid")).toEqual(["PREMIUM"]);
    expect(kindsFromText("Approve in to-do section say all paid")).toEqual([]);
  });

  it("reads SIP frequency and day only when stated", () => {
    expect(frequencyFromText("5k quarterly")).toBe("QUARTERLY");
    expect(frequencyFromText("5k per month")).toBe("MONTHLY");
    expect(frequencyFromText("add one sip 5k")).toBeNull();
    expect(dayFromText("start a SIP on the 5th")).toBe(5);
    expect(dayFromText("start a SIP")).toBeUndefined();
  });
});

describe("approval-gated tools: strict inputs", () => {
  it("rejects a bulk approval with extra fields or more than 25 items", () => {
    expect(confirmPendingSchema.safeParse({ items: [{ alertId: "a", title: "t", kind: "PREMIUM" }], userId: "x" }).success).toBe(false);
    expect(confirmPendingSchema.safeParse({ items: Array.from({ length: 26 }, (_, i) => ({ alertId: `a${i}`, title: "t", kind: "PREMIUM" })) }).success).toBe(false);
  });
  it("rejects a SIP below ₹100 or with an unknown frequency", () => {
    const base = { investmentId: "i", investmentName: "Fund", amount: 5000, frequency: "MONTHLY", isChange: false };
    expect(createSipSchema.safeParse(base).success).toBe(true);
    expect(createSipSchema.safeParse({ ...base, amount: 50 }).success).toBe(false);
    expect(createSipSchema.safeParse({ ...base, frequency: "DAILY" }).success).toBe(false);
  });
  it("registers the write tools as HIGH risk so they always need approval", () => {
    const registry = new ToolRegistryService({} as never);
    new PlanningToolsService(registry, {} as never, {} as never, {} as never, undefined).onModuleInit();
    const tools = Object.fromEntries(registry.list().map((t) => [t.name, t]));
    expect(tools.create_sip.requiresApproval).toBe(true);
    expect(tools.confirm_pending_items.requiresApproval).toBe(true);
    for (const read of ["affordability_check", "purchase_planner", "sip_overview", "pending_confirmations"]) expect(tools[read].requiresApproval).toBe(false);
  });
});
