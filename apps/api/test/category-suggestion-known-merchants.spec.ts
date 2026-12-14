import { CategorySuggestionService } from "../src/ai/copilot-ingestion/merchant/category-suggestion.service";

const categories = [
  { id: "c-food", name: "Food & Dining" },
  { id: "c-util", name: "Utilities" },
  { id: "c-trans", name: "Transport" },
  { id: "c-shop", name: "Shopping" },
];

function build(opts: { memory?: any; ai?: { label: string; confidence: number } | "down" }) {
  const gateway: any = {
    classify: async () => {
      if (opts.ai === "down") {
        const { AiUnavailableException } = require("../src/ai/exceptions/ai.exceptions");
        throw new AiUnavailableException("down");
      }
      if (!opts.ai) return { data: { label: "Nope" }, confidence: 0.1 };
      return { data: { label: opts.ai.label }, confidence: opts.ai.confidence };
    },
  };
  const memory: any = {
    lookup: async () => opts.memory ?? null,
    lookupFuzzy: async () => null,
    globalLookup: async () => null,
  };
  const ranking: any = {
    rank: async (_u: string, c: any) => {
      const best = c.memory ?? c.ai ?? c.global;
      return best ? { ...best, source: c.memory ? "personal_memory" : "ai_classification" } : null;
    },
  };
  return new CategorySuggestionService(gateway, memory, ranking);
}

describe("CategorySuggestionService — well-known merchants", () => {
  it("prefers the known-merchant rule when the AI guesses a different category with modest confidence", async () => {
    const s = await build({ ai: { label: "Utilities", confidence: 0.43 } }).suggest("u1", "Swiggy", categories);
    expect(s.categoryName).toBe("Food & Dining");
    expect(s.source).toBe("rule_based_fallback");
  });

  it("uses the known category without calling the AI (speed: one AI call per line made imports slow)", async () => {
    let calls = 0;
    const svc = build({ ai: { label: "Shopping", confidence: 0.92 } });
    const gw = (svc as any).gateway;
    const orig = gw.classify;
    gw.classify = async (...a: any[]) => { calls++; return orig(...a); };
    const s = await svc.suggest("u1", "Zomato", categories);
    expect(s.categoryName).toBe("Food & Dining");
    expect(s.source).toBe("rule_based_fallback");
    expect(calls).toBe(0);
  });

  it("never overrides the user's own merchant memory", async () => {
    const mem = { categoryId: "c-util", categoryName: "Utilities", confidence: 0.5, sampleSize: 1 };
    const s = await build({ memory: mem, ai: { label: "Utilities", confidence: 0.4 } }).suggest("u1", "Swiggy", categories);
    expect(s.categoryName).toBe("Utilities");
  });

  it("leaves unknown merchants to the AI", async () => {
    const s = await build({ ai: { label: "Utilities", confidence: 0.4 } }).suggest("u1", "Ramesh Kirana Stores", categories);
    expect(s.categoryName).toBe("Utilities");
  });

  it("still uses the rule when the AI is unavailable", async () => {
    const s = await build({ ai: "down" }).suggest("u1", "Uber Trip", categories);
    expect(s.categoryName).toBe("Transport");
  });
});

describe("ruleBasedCategorySuggestion hint order", () => {
  it("prefers the first hint: rent goes to 'Rent' even when 'Housing' is listed first", () => {
    const { ruleBasedCategorySuggestion } = require("../src/ai/copilot-ingestion/merchant/rule-based-category-fallback");
    const r = ruleBasedCategorySuggestion("Rent Transfer To Landlord", [{ id: "h", name: "Housing" }, { id: "r", name: "Rent" }]);
    expect(r.categoryName).toBe("Rent");
  });
});
