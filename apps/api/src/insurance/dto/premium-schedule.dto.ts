import { IsBoolean, IsDateString, IsIn, IsInt, IsNumber, IsOptional, IsPositive, IsString, Max, MaxLength, Min, ValidateIf } from "class-validator";
import { Transform } from "class-transformer";

const PAYMENT_METHODS = ["CASH", "UPI", "CARD", "BANK_TRANSFER", "WALLET", "OTHER"] as const;

// PUT /insurance/:id/premium-schedule — set up or change a policy's premium schedule.
// mode: AUTO = add the premium to Expenses on its due date; ASK = notify me and wait for "Paid";
// OFF = no schedule (the policy works exactly as before).
export class PremiumScheduleDto {
  @IsIn(["OFF", "ASK", "AUTO"])
  mode!: "OFF" | "ASK" | "AUTO";

  @IsOptional()
  @IsIn(["WEEKLY", "MONTHLY", "QUARTERLY", "YEARLY", "ONE_TIME"])
  frequency?: "WEEKLY" | "MONTHLY" | "QUARTERLY" | "YEARLY" | "ONE_TIME";

  // Premium per period. Changing it logs an amount change from amountEffectiveFrom (default today);
  // past periods keep the amount that applied to them.
  @IsOptional()
  @IsNumber({ maxDecimalPlaces: 2 })
  @IsPositive()
  @Max(999999999999.99)
  amount?: number;

  @IsOptional()
  @IsDateString()
  amountEffectiveFrom?: string;

  @ValidateIf((_, v) => v !== undefined)
  @IsDateString()
  premiumStartDate?: string;

  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(31)
  premiumDueDay?: number | null;

  @IsOptional()
  @ValidateIf((_, v) => v !== null)
  @IsDateString()
  policyStartDate?: string | null;

  @IsOptional()
  @ValidateIf((_, v) => v !== null)
  @IsDateString()
  policyEndDate?: string | null;

  @IsOptional()
  @ValidateIf((_, v) => v !== null)
  @IsString()
  categoryId?: string | null;

  @IsOptional()
  @ValidateIf((_, v) => v !== null)
  @IsIn(PAYMENT_METHODS as unknown as string[])
  paymentMethod?: (typeof PAYMENT_METHODS)[number] | null;

  @IsOptional()
  @IsBoolean()
  autoRollRenewal?: boolean;
}

// POST /insurance/:id/premium-schedule/periods/:periodKey — one decision about one premium period.
export class PremiumPeriodActionDto {
  @IsIn(["PAID", "ADD", "LINK", "UNLINK", "SKIP", "NOT_TRACKED", "REOPEN"])
  action!: "PAID" | "ADD" | "LINK" | "UNLINK" | "SKIP" | "NOT_TRACKED" | "REOPEN";

  // PAID / ADD: a different amount for this period only.
  @IsOptional()
  @IsNumber({ maxDecimalPlaces: 2 })
  @IsPositive()
  @Max(999999999999.99)
  amount?: number;

  @IsOptional()
  @IsDateString()
  paidAt?: string;

  // LINK: the existing manual expense to attach.
  @IsOptional()
  @IsString()
  expenseId?: string;

  @IsOptional()
  @Transform(({ value }) => (typeof value === "string" ? value.trim() : value))
  @IsString()
  @MaxLength(300)
  notes?: string;
}

export const PERIOD_KEY_PATTERN = /^(\d{4}(-(0[1-9]|1[0-2]))?|\d{4}-Q[1-4]|\d{4}-W\d{2}|ONE_TIME)$/;
