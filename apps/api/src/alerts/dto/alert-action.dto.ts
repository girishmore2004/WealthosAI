import { IsDateString, IsIn, IsInt, IsNumber, IsOptional, IsPositive, IsString, Max, Min } from "class-validator";

export const ALERT_VERBS = ["PAID", "PAID_AMOUNT", "SKIP", "FAILED", "LINK", "CONFIRM", "RECEIVED", "UNDO", "OK"] as const;

// POST /alerts/:id/act — press one button on an actionable notification.
export class AlertActionDto {
  @IsIn(ALERT_VERBS as unknown as string[])
  action!: (typeof ALERT_VERBS)[number];

  // PAID_AMOUNT / RECEIVED (partial): the amount actually paid / received.
  @IsOptional()
  @IsNumber({ maxDecimalPlaces: 2 })
  @IsPositive()
  @Max(999999999999.99)
  amount?: number;

  // LINK: the expense to attach (defaults to the suggested one).
  @IsOptional()
  @IsString()
  expenseId?: string;

  // PAID / RECEIVED / CONFIRM: the date it happened (defaults to today).
  @IsOptional()
  @IsDateString()
  date?: string;
}

export class AlertSnoozeDto {
  @IsInt()
  @Min(1)
  @Max(30)
  days!: number;
}
