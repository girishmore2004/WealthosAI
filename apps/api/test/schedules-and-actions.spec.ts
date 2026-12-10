import { premiumDueDates, nextPremiumDueDate, premiumDueDateAt, premiumPeriodKey } from "../src/insurance/insurance-premium.util";
import { amountFromText } from "../src/ai/agent/tools/money-action-tools.service";
import { classifyIntentRules } from "../src/ai/agent/intent/intent-rules";

const d = (s: string) => new Date(`${s}T00:00:00Z`);
const days = (xs: Date[]) => xs.map((x) => x.toISOString().slice(0, 10));

describe("premium schedule due dates", () => {
  it("monthly on the 31st clamps to the end of shorter months", () => {
    const spec = { frequency: "MONTHLY" as const, startDate: d("2026-01-31") };
    expect(days(premiumDueDates(spec, d("2026-01-01"), d("2026-04-30")))).toEqual(["2026-01-31", "2026-02-28", "2026-03-31", "2026-04-30"]);
  });

  it("an explicit due day overrides the start date's day", () => {
    const spec = { frequency: "MONTHLY" as const, startDate: d("2026-03-10"), dueDay: 5 };
    expect(days(premiumDueDates(spec, d("2026-03-01"), d("2026-05-31")))).toEqual(["2026-03-05", "2026-04-05", "2026-05-05"]);
  });

  it("quarterly and yearly schedules give one period key each", () => {
    const q = { frequency: "QUARTERLY" as const, startDate: d("2026-02-15") };
    const qDates = premiumDueDates(q, d("2026-01-01"), d("2026-12-31"));
    expect(days(qDates)).toEqual(["2026-02-15", "2026-05-15", "2026-08-15", "2026-11-15"]);
    expect(qDates.map((x) => premiumPeriodKey("QUARTERLY", x))).toEqual(["2026-Q1", "2026-Q2", "2026-Q3", "2026-Q4"]);
    const y = { frequency: "YEARLY" as const, startDate: d("2024-03-20") };
    expect(premiumDueDates(y, d("2024-01-01"), d("2026-12-31")).map((x) => premiumPeriodKey("YEARLY", x))).toEqual(["2024", "2025", "2026"]);
  });

  it("stops at the end date and handles one-time premiums", () => {
    const spec = { frequency: "YEARLY" as const, startDate: d("2020-06-01"), endDate: d("2022-06-01") };
    expect(days(premiumDueDates(spec, d("2019-01-01"), d("2030-01-01")))).toEqual(["2020-06-01", "2021-06-01", "2022-06-01"]);
    expect(nextPremiumDueDate(spec, d("2022-06-02"))).toBeNull();
    const once = { frequency: "ONE_TIME" as const, startDate: d("2026-05-01") };
    expect(days(premiumDueDates(once, d("2026-01-01"), d("2027-01-01")))).toEqual(["2026-05-01"]);
  });

  it("the next due date is today when a premium falls due today", () => {
    const spec = { frequency: "MONTHLY" as const, startDate: d("2026-01-15") };
    expect(nextPremiumDueDate(spec, d("2026-12-15"))?.toISOString().slice(0, 10)).toBe("2026-12-15");
    expect(premiumDueDateAt(spec, 11).toISOString().slice(0, 10)).toBe("2026-12-15");
  });
});

describe("agent money actions", () => {
  it("reads rupee amounts the way people write them", () => {
    expect(amountFromText("add ₹4,500 groceries")).toBe(4500);
    expect(amountFromText("spent rs 450 on swiggy")).toBe(450);
    expect(amountFromText("Rahul returned 1.5 lakh")).toBe(150000);
    expect(amountFromText("paid 2k for petrol")).toBe(2000);
    expect(amountFromText("mark my SIP paid")).toBeNull();
  });

  it("routes everyday records to the right approval-gated tool", () => {
    expect(classifyIntentRules("Mark my Axis SIP paid").actionTool).toBe("record_sip_payment");
    expect(classifyIntentRules("Record HDFC Life premium paid today").actionTool).toBe("record_premium_payment");
    expect(classifyIntentRules("Add ₹450 expense for Swiggy").actionTool).toBe("add_expense");
    expect(classifyIntentRules("Record that Rahul returned 5000").actionTool).toBe("record_money_returned");
    // Unchanged behaviour
    expect(classifyIntentRules("Create a goal to save 5 lakh").actionTool).toBe("create_goal");
    expect(classifyIntentRules("How much did I spend last month?").intent).not.toBe("action_request");
  });
});

describe("premium schedule — long-running policies", () => {
  it("still finds today's period for a monthly policy that started many years ago", () => {
    const spec = { frequency: "MONTHLY" as const, startDate: d("2015-01-10") };
    expect(days(premiumDueDates(spec, d("2026-12-01"), d("2026-12-31"), 60))).toEqual(["2026-12-10"]);
  });
});
