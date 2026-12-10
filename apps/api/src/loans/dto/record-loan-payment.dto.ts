import { IsDateString, IsNumber, IsOptional, IsPositive, Matches, Max } from "class-validator";

// POST /loans/:id/payments — mark one month's EMI as paid.
export class RecordLoanPaymentDto {
  @IsOptional()
  @Matches(/^\d{4}-(0[1-9]|1[0-2])$/, { message: "period must look like 2026-12" })
  period?: string;

  @IsOptional()
  @IsDateString()
  paidAt?: string;

  // Defaults to the loan's EMI. A larger amount is NOT a prepayment tool — use the prepayment simulator.
  @IsOptional()
  @IsNumber({ maxDecimalPlaces: 2 })
  @IsPositive()
  @Max(999999999999.99)
  amount?: number;
}
