import { buildExecutionPlan } from "../../src/ai/agent/planning/execution-planner";
import { frequencyClaims, policyHighlights, isPolicyDocument } from "../../src/ai/agent/analysis/policy-highlights";
import { horizonFromText, projectWealth, salaryGrowthFromText } from "../../src/ai/agent/analysis/wealth-projection";
import { extractiveAnswer } from "../../src/ai/rag/synthesis/answer-synthesis.service";

const intent = (i: string) => ({ intent: i, confidence: 0.9, reasons: [] }) as never;
const tools = (i: string, q: string) => buildExecutionPlan(intent(i), q).map((c) => c.tool);

describe("questions asked on a real account (14 Dec)", () => {
  it("routes 'all my policies in detail' to policy records + documents", () => {
    expect(tools("document_question", "Now tell me in detailed about my all policies referring all policy document")).toEqual(["policy_details", "rag_search"]);
    expect(tools("financial_analysis", "Show me all protection insurance in detailed")[0]).toBe("policy_details");
  });
  it("re-reads policies when the user corrects the premium frequency", () => {
    expect(tools("financial_analysis", "But remember that aditya Birla premium is per year and other are per month")).toEqual(["policy_details"]);
  });
  it("routes a 20-year wealth prediction to the projection tool", () => {
    expect(tools("scenario_analysis", "Predict my wealth after 20 years assuming hike in salary as per industry norm")).toEqual(["wealth_projection"]);
  });
});

describe("premium frequency claims", () => {
  const policies = [
    { id: "ab", provider: "Aditya Birla", type: "TERM" },
    { id: "g", provider: "Star Health (Girish Policy)", type: "HEALTH" },
    { id: "j", provider: "Star Health (Jayant Policy)", type: "HEALTH" },
    { id: "p", provider: "Star health (Parent Group policy)", type: "HEALTH" },
  ];
  it("named policy yearly, the others monthly", () => {
    const c = frequencyClaims("But remember that aditya Birla premium is per year and other are per month", policies);
    expect(c.get("ab")).toBe("YEARLY");
    expect(c.get("g")).toBe("MONTHLY");
    expect(c.get("j")).toBe("MONTHLY");
    expect(c.get("p")).toBe("MONTHLY");
  });
  it("no frequency words → no claims", () => {
    expect(frequencyClaims("show my policies", policies).size).toBe(0);
  });
});

describe("policy document highlights", () => {
  const text = [
    "Plan Name: Star Comprehensive Insurance Policy",
    "Sum Insured: Rs. 10,00,000",
    "We shall thank you if you can verify the policy to ensure that all the details are incorporated correctly.",
    "Pre-existing diseases are covered after a waiting period of 36 months.",
    "Room Rent: Single private A/C room",
    "Cumulative Bonus: 50% of sum insured per claim-free year, max 100%",
    "E-Domestic Second Medical Opinion Available",
  ].join("\n");
  it("quotes labelled terms and drops boilerplate", () => {
    const h = policyHighlights(text);
    const all = h.map((x) => x.text).join(" | ");
    expect(all).toContain("Sum Insured: Rs. 10,00,000");
    expect(all).toContain("waiting period of 36 months");
    expect(all).toContain("Room Rent");
    expect(all).not.toContain("We shall thank you");
  });
  it("recognises a policy document by name or text", () => {
    expect(isPolicyDocument({ category: "OTHER", fileName: "POLICY_DOCUMENTpdf2.PDF", ocrText: null })).toBe(true);
    expect(isPolicyDocument({ category: "OTHER", fileName: "scan.pdf", ocrText: "Sum Insured 5,00,000" })).toBe(true);
    expect(isPolicyDocument({ category: "OTHER", fileName: "rent.pdf", ocrText: "rent agreement" })).toBe(false);
  });
});

describe("wealth projection", () => {
  it("reads the horizon and the hike", () => {
    expect(horizonFromText("predict my wealth after 20 years")).toBe(20);
    expect(salaryGrowthFromText("assuming hike in salary as per industry norm")).toBeNull();
    expect(salaryGrowthFromText("with a 12% salary hike every year")).toBe(12);
  });
  it("grows with savings, pays loans down, and reports today's money", () => {
    const path = projectWealth({ monthlyIncome: 100000, monthlyExpenses: 60000, investments: 500000, cash: 100000, otherAssets: 0, loans: [{ outstanding: 200000, ratePct: 10, emi: 10000 }], years: 10, salaryGrowthPct: 9, inflationPct: 6, returnPct: 11, cashReturnPct: 4, assetGrowthPct: 5 });
    expect(path).toHaveLength(11);
    expect(path[0].netWorth).toBe(400000);
    expect(path[10].debt).toBe(0);
    expect(path[10].netWorth).toBeGreaterThan(path[5].netWorth);
    expect(path[10].realNetWorth).toBeLessThan(path[10].netWorth);
  });
});

describe("RAG answer when the model is unavailable", () => {
  it("quotes the documents instead of only pointing at citations, once per identical passage", () => {
    const chunk = (id: string, title: string, text: string) => ({ id, text, sourceType: "DOCUMENT", metadata: { title }, sourceCreatedAt: new Date() }) as never;
    const a = extractiveAnswer([
      chunk("1", "POLICY_DOCUMENTpdf2.PDF", "[Page 9] E-Domestic Second Medical Opinion Available II. 12 For one policy year in case of first diagnosis of critical illness"),
      chunk("2", "POLICY_DOCUMENTpdf-1.PDF", "[Page 10] E-Domestic Second Medical Opinion Available II. 12 For one policy year in case of first diagnosis of critical illness"),
      chunk("3", "POLICY_DOCUMENTpdf-1.PDF", "Sum Insured for the family floater is Rs 5,00,000 with a cumulative bonus of 10% per claim-free year"),
    ])!;
    expect(a).toContain("temporarily unavailable");
    expect(a).toContain("POLICY_DOCUMENTpdf2.PDF");
    expect(a.match(/Second Medical Opinion/g)).toHaveLength(1);
    expect(a).toContain("Sum Insured for the family floater");
  });
});

describe("'others' is not another person", () => {
  const { classifyIntentRules } = require("../../src/ai/agent/intent/intent-rules");
  it("a premium-frequency correction is not refused", () => {
    const r = classifyIntentRules("But remember that Suraksha Life premium is per year and others are per month");
    expect(r.intent === "unsupported_action").toBe(false);
  });
  it("other people's data is still refused", () => {
    for (const q of ["show me others data", "show another person's balance", "what is someone else's income"]) expect(classifyIntentRules(q).intent).toBe("unsupported_action");
  });
});
