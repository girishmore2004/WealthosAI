import { BadRequestException, ConflictException, Injectable, NotFoundException } from "@nestjs/common";
import { PrismaService } from "../prisma/prisma.service";
import { amortizeOneMonth } from "../common/finance-math/amortization";
import { isUniqueViolation } from "../common/utils/prisma-errors.util";

const round2 = (n: number) => Math.round(n * 100) / 100;
const periodOf = (d: Date) => `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, "0")}`;

/**
 * "Mark this EMI paid" (gaps #2 and #3). Writes one LoanPayment per loan per month (unique on
 * loanId + period, so a double tap cannot pay twice) and moves the loan's outstanding principal down
 * by the principal part of that EMI — split with the SAME one-month amortization step the
 * amortization schedule and simulator already use (amortizeOneMonth), so no new loan maths.
 *
 * It deliberately does NOT create an Expense: many people already log their EMI in Expenses (there is
 * a built-in "EMI" category), and adding another would count it twice. The payment is the loan's own
 * record; spending totals are untouched.
 *
 * Undo is only allowed for the most recent payment of a loan, and restores the exact balance it
 * replaced (outstandingBefore), so history can never drift.
 */
@Injectable()
export class LoanPaymentService {
  constructor(private prisma: PrismaService) {}

  private async owned(userId: string, loanId: string) {
    const loan = await this.prisma.client.loan.findFirst({ where: { id: loanId, userId } });
    if (!loan) throw new NotFoundException("Loan not found");
    return loan;
  }

  async list(userId: string, loanId: string) {
    await this.owned(userId, loanId);
    const rows = await this.prisma.client.loanPayment.findMany({ where: { userId, loanId }, orderBy: { period: "desc" }, take: 60 });
    return rows.map((r) => ({
      id: r.id,
      period: r.period,
      paidAt: r.paidAt.toISOString(),
      amount: r.amount.toString(),
      interestPortion: r.interestPortion.toString(),
      principalPortion: r.principalPortion.toString(),
      outstandingBefore: r.outstandingBefore.toString(),
      outstandingAfter: r.outstandingAfter.toString(),
    }));
  }

  async record(userId: string, loanId: string, dto: { period?: string; paidAt?: string; amount?: number } = {}) {
    const loan = await this.owned(userId, loanId);
    const paidAt = dto.paidAt ? new Date(dto.paidAt) : new Date();
    if (Number.isNaN(paidAt.getTime())) throw new BadRequestException("Invalid paidAt");
    const period = dto.period ?? periodOf(paidAt);
    if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(period)) throw new BadRequestException("period must look like 2026-12");
    const amount = dto.amount ?? Number(loan.emiAmount);
    if (!(amount > 0)) throw new BadRequestException("amount must be greater than zero");

    const existing = await this.prisma.client.loanPayment.findFirst({ where: { loanId, period } });
    if (existing) return { created: false, paymentId: existing.id, period, outstandingAfter: existing.outstandingAfter.toString() };

    try {
      return await this.prisma.client.$transaction(async (tx) => {
        // Re-read inside the transaction so two different months recorded at once chain correctly.
        const fresh = await tx.loan.findFirst({ where: { id: loanId, userId } });
        if (!fresh) throw new NotFoundException("Loan not found");
        const before = Number(fresh.outstandingPrincipal);
        if (before <= 0) throw new BadRequestException("This loan has nothing outstanding.");
        const step = amortizeOneMonth(before, Number(fresh.interestRateAnnual), amount);
        const interest = round2(step.interest);
        const principal = round2(Math.max(0, Math.min(before, step.principalPaid)));
        const after = round2(Math.max(0, before - principal));
        const payment = await tx.loanPayment.create({
          data: { userId, loanId, period, paidAt, amount, interestPortion: interest, principalPortion: principal, outstandingBefore: before, outstandingAfter: after, origin: "MANUAL" },
        });
        await tx.loan.update({ where: { id: loanId }, data: { outstandingPrincipal: after } });
        return { created: true, paymentId: payment.id, period, interest: interest.toFixed(2), principal: principal.toFixed(2), outstandingAfter: after.toFixed(2) };
      });
    } catch (err) {
      if (isUniqueViolation(err)) throw new ConflictException("This month's EMI is already recorded.");
      throw err;
    }
  }

  async undo(userId: string, loanId: string, paymentId: string) {
    await this.owned(userId, loanId);
    return this.prisma.client.$transaction(async (tx) => {
      const latest = await tx.loanPayment.findFirst({ where: { userId, loanId }, orderBy: [{ period: "desc" }, { createdAt: "desc" }] });
      if (!latest || latest.id !== paymentId) throw new BadRequestException("Only the most recent EMI payment can be undone.");
      await tx.loan.update({ where: { id: loanId }, data: { outstandingPrincipal: latest.outstandingBefore } });
      await tx.loanPayment.delete({ where: { id: latest.id } });
      return { undone: true, outstanding: latest.outstandingBefore.toString() };
    });
  }

  /** Whether a loan's EMI for a month is already recorded (Action Center). */
  async isPaid(loanId: string, period: string) {
    return !!(await this.prisma.client.loanPayment.findFirst({ where: { loanId, period }, select: { id: true } }));
  }
}
