import { mapInOrder } from "../src/ai/copilot-ingestion/copilot-ingestion.service";
import { linesWorthAiFallback } from "../src/ai/copilot-ingestion/parsing/statement-parser";

describe("statement import speed helpers", () => {
  it("mapInOrder keeps the original order and never runs more than the limit at once", async () => {
    let running = 0;
    let peak = 0;
    const out = await mapInOrder([50, 10, 30, 5, 20, 1], 3, async (ms, i) => {
      running++;
      peak = Math.max(peak, running);
      await new Promise((r) => setTimeout(r, ms));
      running--;
      return i * 10;
    });
    expect(out).toEqual([0, 10, 20, 30, 40, 50]);
    expect(peak).toBeLessThanOrEqual(3);
  });

  it("mapInOrder handles an empty list", async () => {
    expect(await mapInOrder([], 4, async (x) => x)).toEqual([]);
  });

  it("only lines carrying an amount are offered to the AI fallback", () => {
    expect(
      linesWorthAiFallback([
        "WealthOS Demo Bank - DEMO statement (not a real account)",
        "Txn Date Description Debit Credit Balance",
        "02 Dec 2026",
        "SWIGGY ORDER 452.00",
        "UBER 386.00 Dr",
      ]),
    ).toEqual(["SWIGGY ORDER 452.00", "UBER 386.00 Dr"]);
  });
});
