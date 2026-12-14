import { ReconciliationService, ALREADY_RECORDED_PREFIX } from "../src/ai/copilot-ingestion/reconciliation/reconciliation.service";

const DEC6 = new Date("2026-12-06T00:00:00Z");

function build(data: { investments?: any[]; cashflows?: any[]; loans?: any[]; loanPayments?: any[]; policies?: any[]; premiumEvents?: any[] }) {
  const inRange = (d: Date, r: any) => (!r?.gte || d >= r.gte) && (!r?.lte || d <= r.lte);
  const prisma: any = {
    client: {
      investment: { findMany: async () => data.investments ?? [] },
      investmentCashflow: {
        findFirst: async ({ where }: any) =>
          (data.cashflows ?? []).find((c) => c.investmentId === where.investmentId && c.type === where.type && inRange(c.occurredAt, where.occurredAt)) ?? null,
      },
      loanPayment: { findFirst: async ({ where }: any) => (data.loanPayments ?? []).find((p) => p.loanId === where.loanId && p.period === where.period) ?? null },
      insurancePolicy: { findMany: async () => data.policies ?? [] },
      insurancePremiumEvent: {
        findFirst: async ({ where }: any) =>
          (data.premiumEvents ?? []).find((e) => where.policyId.in.includes(e.policyId) && where.status.in.includes(e.status) && inRange(e.dueDate, where.dueDate)) ?? null,
      },
    },
  };
  const loans = { list: async () => data.loans ?? [] } as never;
  const investments = { list: async () => (data.investments ?? []).map((i) => ({ ...i, purchaseDate: new Date("2020-01-01") })) } as never;
  return new ReconciliationService(loans, investments, prisma);
}

const nifty = { id: "inv-nifty", name: "Nifty 50 Index Fund (Direct)", monthlyContribution: 15000, contributionDay: 5, sipActive: true, sipMode: "AUTO", sipAutoFrom: new Date("2026-01-01") };
const flexi = { id: "inv-flexi", name: "Flexi Cap Fund (Direct)", monthlyContribution: 10000, contributionDay: 5, sipActive: true, sipMode: "ASK", sipAutoFrom: null };

describe("ReconciliationService — already paid by autopay", () => {
  it("SIP already posted by autopay is flagged to skip", async () => {
    const svc = build({ investments: [nifty, flexi], cashflows: [{ investmentId: "inv-nifty", type: "CONTRIBUTION", amount: 15000, occurredAt: new Date("2026-12-05T00:00:00Z"), origin: "RECURRING" }] });
    const r = await svc.classifyLine("u1", { merchantNormalized: "Ach D Nifty 50 Index Sip", amount: 15000, date: DEC6 });
    expect(r.transactionKind).toBe("INVESTMENT_CONTRIBUTION");
    expect(r.matchedRecordId).toBe("inv-nifty");
    expect(r.reconciliationNote!.startsWith(ALREADY_RECORDED_PREFIX)).toBe(true);
    expect(r.reconciliationNote).toContain("autopay");
  });

  it("matches a SIP by amount when the narration has no fund name", async () => {
    const svc = build({ investments: [nifty, flexi], cashflows: [{ investmentId: "inv-flexi", type: "CONTRIBUTION", amount: 10000, occurredAt: new Date("2026-12-05T00:00:00Z"), origin: "MANUAL" }] });
    const r = await svc.classifyLine("u1", { merchantNormalized: "Ach D Hdfc Mf Sip", amount: 10000, date: DEC6 });
    expect(r.matchedRecordId).toBe("inv-flexi");
    expect(r.reconciliationNote!.startsWith(ALREADY_RECORDED_PREFIX)).toBe(true);
  });

  it("an Auto SIP not yet posted is still flagged as handled by autopay", async () => {
    const svc = build({ investments: [nifty] });
    const r = await svc.classifyLine("u1", { merchantNormalized: "Nifty 50 Index Sip", amount: 15000, date: DEC6 });
    expect(r.reconciliationNote!.startsWith(ALREADY_RECORDED_PREFIX)).toBe(true);
  });

  it("an Ask-mode SIP not yet recorded tells the user to mark it paid under Investments", async () => {
    const svc = build({ investments: [flexi] });
    const r = await svc.classifyLine("u1", { merchantNormalized: "Flexi Cap Sip", amount: 10000, date: DEC6 });
    expect(r.reconciliationNote!.startsWith(ALREADY_RECORDED_PREFIX)).toBe(false);
    expect(r.reconciliationNote).toContain("mark the instalment paid under Investments");
  });

  it("an unknown SIP keeps the old 'no matching record' note", async () => {
    const svc = build({ investments: [nifty, flexi] });
    const r = await svc.classifyLine("u1", { merchantNormalized: "Ach D Hdfc Mf Sip Axisbluechip", amount: 5000, date: DEC6 });
    expect(r.matchedRecordId).toBeNull();
    expect(r.reconciliationNote).toContain("no matching Investment record");
  });

  it("loan EMI already marked paid for the month is flagged", async () => {
    const loan = { id: "loan-home", lender: "Metro Housing Finance", emiAmount: 30548 };
    const svc = build({ loans: [loan], loanPayments: [{ loanId: "loan-home", period: "2026-12", amount: 30548, paidAt: new Date("2026-12-05T00:00:00Z") }] });
    const r = await svc.classifyLine("u1", { merchantNormalized: "Metro Housing Emi", amount: 30548, date: DEC6 });
    expect(r.transactionKind).toBe("LOAN_EMI");
    expect(r.reconciliationNote!.startsWith(ALREADY_RECORDED_PREFIX)).toBe(true);
  });

  it("insurance premium already posted is flagged; an ordinary expense is untouched", async () => {
    const policy = { id: "pol-term", provider: "Suraksha Life Insurance", premiumAmount: 16500, premiumMode: "AUTO" };
    const svc = build({ policies: [policy], premiumEvents: [{ policyId: "pol-term", status: "POSTED", dueDate: new Date("2026-12-18T00:00:00Z"), amount: 16500 }] });
    const r = await svc.classifyLine("u1", { merchantNormalized: "Suraksha Life Premium", amount: 16500, date: new Date("2026-12-20T00:00:00Z") });
    expect(r.transactionKind).toBe("EXPENSE");
    expect(r.reconciliationNote!.startsWith(ALREADY_RECORDED_PREFIX)).toBe(true);
    const plain = await svc.classifyLine("u1", { merchantNormalized: "Swiggy", amount: 452, date: DEC6 });
    expect(plain.reconciliationNote).toBeNull();
  });

  it("without the database it behaves exactly as before", async () => {
    const svc = new ReconciliationService({ list: async () => [] } as never, { list: async () => [] } as never);
    const r = await svc.classifyLine("u1", { merchantNormalized: "Nifty 50 Index Sip", amount: 15000, date: DEC6 });
    expect(r.matchedRecordId).toBeNull();
  });
});
