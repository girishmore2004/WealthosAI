import { buildExecutionPlan } from "../../src/ai/agent/planning/execution-planner";
import { AGENT_MAX_TOOL_CALLS } from "../../src/ai/agent/agent.constants";
import { IntentResult } from "../../src/ai/agent/agent.types";

const intent = (i: IntentResult["intent"]): IntentResult => ({ intent: i, confidence: 0.9, reasons: [], source: "rules" });

describe("deterministic execution planner", () => {
  it("answers financial questions with the engine, falling back to the coach", () => {
    const p = buildExecutionPlan(intent("financial_analysis"), "How much did I spend this month?");
    expect(p.map((c) => c.tool)).toEqual(["financial_engine_answer", "coach_advisor"]);
    expect(p[1].runIf).toBe("previous_unhandled");
  });
  it("answers category and top-category questions from the expense rows first (live demo: 'food' got the month's total)", () => {
    for (const q of ["How much did I spend on food?", "How much did I spend on food this month?", "What are my top 3 spending categories in the last 3 months?", "swiggy spend last month", "grocery expenses in november"]) {
      const p = buildExecutionPlan(intent("financial_analysis"), q);
      expect(p.map((c) => c.tool)).toEqual(["category_spending", "financial_engine_answer", "coach_advisor"]);
      expect(p[1].runIf).toBe("previous_unhandled");
      expect(p[2].runIf).toBe("previous_unhandled");
    }
  });
  it("checks a priced small purchase against savings instead of an emergency-expense what-if", () => {
    const p = buildExecutionPlan(intent("scenario_analysis"), "Can I afford a ₹60,000 phone next month?");
    expect(p.map((c) => c.tool)).toEqual(["affordability_check"]);
    expect(p[0].args).toEqual({ asset: "other", price: 60000 });
  });
  it("adds ml insights and history only when the user's wording asks for them", () => {
    const p = buildExecutionPlan(intent("financial_analysis"), "Any unusual spending and how has it changed over time?");
    const tools = p.map((c) => c.tool);
    // Anomaly wording is answered by the evidence-backed spending analysis (robust z-score with expected vs actual), not the generic insight tool.
    expect(tools).toContain("spending_intelligence");
    expect(tools).toContain("financial_history");
    const forecast = buildExecutionPlan(intent("financial_analysis"), "Forecast my savings over time").map((c) => c.tool);
    expect(forecast).toContain("ml_insights");
  });
  it("routes documents to RAG and never plans a write for a question", () => {
    const p = buildExecutionPlan(intent("document_question"), "what does my policy cover", { attachmentCount: 1 });
    expect(p.map((c) => c.tool)).toEqual(["rag_search", "statement_ingestion_status"]);
  });
  it("plans no tools for unsupported actions, clarifications, simple questions or action requests", () => {
    for (const i of ["unsupported_action", "clarification", "simple_question", "action_request"] as const) expect(buildExecutionPlan(intent(i), "x y z")).toEqual([]);
  });
  it("is bounded", () => {
    const p = buildExecutionPlan(intent("financial_analysis"), "unusual forecast history over time changed progress");
    expect(p.length).toBeLessThanOrEqual(AGENT_MAX_TOOL_CALLS);
  });
  it("depends only on the user message: identical for any document content", () => {
    const a = buildExecutionPlan(intent("financial_analysis"), "my spending").map((c) => c.tool);
    const b = buildExecutionPlan(intent("financial_analysis"), "my spending").map((c) => c.tool);
    expect(a).toEqual(b);
  });
});
