import { buildExecutionPlan } from "../../src/ai/agent/planning/execution-planner";
import { loanRemaining, nextDueDate, prepayVsInvest } from "../../src/ai/agent/analysis/obligations";

const intent = (i: string) => ({ intent: i, confidence: 0.9, reasons: [] }) as never;
const first = (i: string, q: string) => buildExecutionPlan(intent(i), q)[0]?.tool;

describe("dedicated answers found in live testing", () => {
  it("routes premiums, loan end dates, prepay-vs-invest and portfolio return to their tools", () => {
    expect(first("financial_analysis", "Show my upcoming insurance premiums")).toBe("premium_overview");
    expect(first("financial_analysis", "when is my next premium due?")).toBe("premium_overview");
    expect(first("financial_analysis", "when will my car loan finish?")).toBe("loan_overview");
    expect(first("financial_analysis", "how many EMIs are left on my home loan")).toBe("loan_overview");
    expect(first("scenario_analysis", "should I prepay my home loan or invest the money?")).toBe("prepay_vs_invest");
    expect(first("financial_analysis", "what's my portfolio return?")).toBe("portfolio_returns");
    expect(first("financial_analysis", "How much did I spend this month?")).toBe("financial_engine_answer");
  });
});

describe("loan and premium arithmetic", () => {
  it("matches the Loans page: ₹80,000 at 12% with ₹4,707 EMI has 19 EMIs left; ₹20,000 prepaid leaves 14", () => {
    expect(loanRemaining(80000, 12, 4707)!.months).toBe(19);
    const c = prepayVsInvest(80000, 12, 4707, 20000, 12)!;
    expect(c.monthsAfter).toBe(14);
    expect(Math.round(c.interestSaved)).toBe(3616);
  });
  it("an EMI below the monthly interest never finishes", () => {
    expect(loanRemaining(1000000, 12, 5000)).toBeNull();
  });
  it("rolls a premium date forward to the next due date", () => {
    const now = new Date("2026-12-14T00:00:00Z");
    expect(nextDueDate(new Date("2026-10-12T00:00:00Z"), "YEARLY", now)!.toISOString().slice(0, 10)).toBe("2027-10-12");
    expect(nextDueDate(new Date("2025-01-20T00:00:00Z"), "MONTHLY", now)!.toISOString().slice(0, 10)).toBe("2026-12-20");
    expect(nextDueDate(new Date("2027-05-10T00:00:00Z"), "QUARTERLY", now)!.toISOString().slice(0, 10)).toBe("2027-02-10");
  });
});
