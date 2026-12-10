// READ-ONLY totals snapshot — run before and after a migration / release and diff the two files:
//
//   npm run db:snapshot --workspace=packages/db -- before.json
//   (deploy / migrate / link premiums)
//   npm run db:snapshot --workspace=packages/db -- after.json
//   diff before.json after.json        # must be empty right after the migration
//
// It only READS (findMany / groupBy / aggregate): no row is created, changed or deleted.
// Per user and per calendar month it records: expense totals (all, by category, by Need/Want),
// income totals, investment contributions, goal-ledger and emergency-reserve balances, and
// receivables outstanding. Amounts are strings so decimals compare exactly.
import { PrismaClient } from "@prisma/client";
import { writeFileSync } from "fs";

const prisma = new PrismaClient();
const month = (d: Date) => d.toISOString().slice(0, 7);
const add = (m: Record<string, number>, k: string, v: unknown) => {
  m[k] = Math.round(((m[k] ?? 0) + Number(v)) * 100) / 100;
};

async function main() {
  const out = process.argv[2] ?? `totals-snapshot-${new Date().toISOString().slice(0, 19).replace(/[:T]/g, "-")}.json`;
  const users = await prisma.user.findMany({ select: { id: true, email: true }, orderBy: { email: "asc" } });
  const categories = new Map((await prisma.category.findMany({ select: { id: true, name: true, type: true } })).map((c) => [c.id, c]));
  const report: Record<string, unknown> = {};

  for (const u of users) {
    const [expenses, incomes, cashflows, goalEntries, reserve, receivables, repayments] = await Promise.all([
      prisma.expense.findMany({ where: { userId: u.id }, select: { amount: true, spentAt: true, categoryId: true, flowType: true } }),
      prisma.income.findMany({ where: { userId: u.id }, select: { amount: true, receivedAt: true } }),
      prisma.investmentCashflow.findMany({ where: { userId: u.id }, select: { amount: true, occurredAt: true, type: true } }),
      prisma.goalEntry.findMany({ where: { userId: u.id }, select: { amount: true, type: true, goalId: true } }),
      prisma.emergencyFundEntry.findMany({ where: { userId: u.id }, select: { amount: true, type: true } }),
      prisma.receivable.findMany({ where: { userId: u.id }, select: { id: true, originalAmount: true, status: true } }),
      prisma.receivableRepayment.findMany({ where: { userId: u.id }, select: { amount: true, receivableId: true } }),
    ]);
    const expenseByMonth: Record<string, number> = {};
    const otherOutflowByMonth: Record<string, number> = {};
    const byCategory: Record<string, number> = {};
    const byType: Record<string, number> = {};
    for (const e of expenses) {
      const m = month(e.spentAt);
      if (e.flowType === "OTHER_OUTFLOW") {
        add(otherOutflowByMonth, m, e.amount);
        continue;
      }
      const c = categories.get(e.categoryId);
      add(expenseByMonth, m, e.amount);
      add(byCategory, `${m} ${c?.name ?? e.categoryId}`, e.amount);
      add(byType, `${m} ${c?.type ?? "?"}`, e.amount);
    }
    const incomeByMonth: Record<string, number> = {};
    for (const i of incomes) add(incomeByMonth, month(i.receivedAt), i.amount);
    const cashflowByMonth: Record<string, number> = {};
    for (const c of cashflows) add(cashflowByMonth, `${month(c.occurredAt)} ${c.type}`, c.amount);
    const goalBalance: Record<string, number> = {};
    for (const g of goalEntries) add(goalBalance, `${g.goalId} ${g.type}`, g.amount);
    const reserveByType: Record<string, number> = {};
    for (const r of reserve) add(reserveByType, r.type, r.amount);
    const returned: Record<string, number> = {};
    for (const r of repayments) add(returned, r.receivableId, r.amount);
    const receivableOutstanding = receivables
      .filter((r) => r.status !== "CANCELLED")
      .reduce((sum, r) => sum + Number(r.originalAmount) - (returned[r.id] ?? 0), 0);

    report[u.email] = {
      expenseByMonth,
      otherOutflowByMonth,
      expenseByCategoryMonth: byCategory,
      expenseByNeedWantMonth: byType,
      incomeByMonth,
      investmentCashflowsByMonth: cashflowByMonth,
      goalLedger: goalBalance,
      emergencyReserve: reserveByType,
      receivableOutstanding: Math.round(receivableOutstanding * 100) / 100,
    };
  }
  writeFileSync(out, JSON.stringify(report, null, 2));
  console.log(`Wrote ${out} for ${users.length} user(s). Nothing in the database was changed.`);
}

main()
  .catch((e) => {
    console.error(e);
    process.exitCode = 1;
  })
  .finally(() => prisma.$disconnect());
