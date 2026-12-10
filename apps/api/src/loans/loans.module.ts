import { Module } from "@nestjs/common";
import { LoansController } from "./loans.controller";
import { LoansService } from "./loans.service";
import { LoanPaymentService } from "./loan-payment.service";
import { IncomeModule } from "../income/income.module";

@Module({
  imports: [IncomeModule],
  controllers: [LoansController],
  providers: [LoansService, LoanPaymentService],
  exports: [LoansService, LoanPaymentService],
})
export class LoansModule {}
