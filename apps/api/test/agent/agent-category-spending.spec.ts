import { answerCategorySpending, matchCategories, periodFromText, smallPurchaseVerdict, isTopCategoriesQuestion } from "../../src/ai/agent/analysis/category-spending";
import { SpendingTx } from "../../src/ai/agent/analysis/spending-intelligence";

const NOW = new Date("2026-12-14T10:00:00Z");
let n = 0;
const tx = (date: string, amount: number, category: string, merchant: string | null = null): SpendingTx => ({ id: `t${n++}`, date: new Date(`${date}T00:00:00Z`), amount, category, categoryType: "WANT", merchant, isRecurring: false });

const ROWS: SpendingTx[] = [
  tx("2026-12-02", 452, "Food & Dining", "Swiggy"),
  tx("2026-12-08", 715.4, "Food & Dining", "Zomato"),
  tx("2026-12-03", 2318.5, "Groceries", "DMart"),
  tx("2026-12-10", 1874, "Utilities", "BESCOM"),
  tx("2026-12-27", 25000, "Rent", "Landlord"),
  tx("2026-11-05", 900, "Food & Dining", "Swiggy"),
  tx("2026-11-20", 3000, "Groceries", "BigBasket"),
  tx("2026-11-21", 25000, "Rent", "Landlord"),
  tx("2026-10-11", 600, "Food & Dining", "Cafe"),
  tx("2026-10-21", 25000, "Rent", "Landlord"),
];
const CATS = ["Food & Dining", "Groceries", "Utilities", "Rent", "Transport"];

describe("category spending answers", () => {
  it("food this month sums only the food category and compares with last month", () => {
    const a = answerCategorySpending("how much did i spend on food this month?", ROWS, NOW);
    expect(a.handled).toBe(true);
    expect(a.text).toContain("₹1,167.40 on Food & Dining");
    expect(a.text).toContain("from ₹900 last month");
  });

  it("top 3 categories over the last 3 months ranks by total", () => {
    const a = answerCategorySpending("What are my top 3 spending categories in the last 3 months?", ROWS, NOW);
    expect(a.text).toContain("Top 3 spending categories — the last 3 months");
    const rows = a.text.split("\n").filter((l) => /^\| \d/.test(l));
    expect(rows).toHaveLength(3);
    expect(rows[0]).toContain("Rent");
    expect(rows[1]).toContain("Groceries");
    expect(rows[2]).toContain("Food & Dining");
  });

  it("a merchant the user names is matched from their rows", () => {
    const a = answerCategorySpending("swiggy spend last month", ROWS, NOW);
    expect(a.handled).toBe(true);
    expect(a.text).toContain("₹900 on Swiggy");
  });

  it("with nothing in the period, says when the category was last recorded", () => {
    const rows = [...ROWS, tx("2026-10-04", 5250, "Childcare", "Daycare")];
    const a = answerCategorySpending("how much do I spend on my kids?", rows, NOW);
    expect(a.text).toContain("no Childcare spending recorded");
    expect(a.text).toContain("₹5,250 in October 2026");
  });

  it("an unknown topic hands off (handled=false) instead of guessing", () => {
    expect(answerCategorySpending("how much did i spend on yachts", ROWS, NOW).handled).toBe(false);
  });

  it("maps everyday words only onto the user's own categories", () => {
    expect(matchCategories("food expenses", CATS)).toEqual(["Food & Dining"]);
    expect(matchCategories("petrol cost", CATS)).toEqual(["Transport"]);
    expect(matchCategories("yacht", CATS)).toEqual([]);
  });

  it("reads periods", () => {
    expect(periodFromText("last month", NOW).label).toContain("November 2026");
    expect(periodFromText("past 3 months", NOW).label).toBe("the last 3 months");
    expect(periodFromText("in october", NOW).label).toBe("October 2026");
    expect(isTopCategoriesQuestion("where does my money go")).toBe(true);
  });
});

describe("small purchase verdict", () => {
  it("yes when spare cash covers it", () => {
    expect(smallPurchaseVerdict({ price: 60000, cashForPurchase: 200000, freeAfterCommitments: 20000, monthlyIncome: 150000, emergencyGap: 0 }).verdict).toBe("yes");
  });
  it("save first with months when surplus exists", () => {
    const v = smallPurchaseVerdict({ price: 60000, cashForPurchase: 20000, freeAfterCommitments: 10000, monthlyIncome: 150000, emergencyGap: 0 });
    expect(v.verdict).toBe("save_first");
    expect(v.text).toContain("about 4 months");
  });
  it("not yet without cash or surplus", () => {
    expect(smallPurchaseVerdict({ price: 60000, cashForPurchase: 0, freeAfterCommitments: -500, monthlyIncome: 50000, emergencyGap: 10000 }).verdict).toBe("not_yet");
  });
});

describe("memory notes in answers", () => {
  it("unconfirmed AI-inferred notes are not appended to ordinary answers", () => {
    const { composeResponse } = require("../../src/ai/agent/response/response-composer");
    const out = composeResponse({
      conversationId: "c1",
      intent: "financial_analysis",
      outcomes: [{ callId: "1", tool: "category_spending", status: "ok", handled: true, text: "You spent ₹900 on Swiggy last month.", evidence: [], calculations: [], warnings: [], assumptions: [], recommendations: [], followUps: [], proposedActions: [], untrusted: false, durationMs: 1 }],
      memories: [{ id: "m1", category: "SEMANTIC", source: "AI_INFERRED", content: "User wants to know how much they spent last month", createdAt: "2026-12-14T00:00:00Z", confidence: 0.5 }],
      proposed: [],
      approvals: [],
      verification: { passed: true, issues: [] },
    });
    expect(out.response).toBe("You spent ₹900 on Swiggy last month.");
  });
});
