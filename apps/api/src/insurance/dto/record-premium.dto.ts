import { IsDateString, IsNumber, IsOptional, IsPositive, IsString, Max, MaxLength } from "class-validator";

// POST /insurance/:id/premiums — the single path for recording a premium payment, manual or
// generated, so the two can never produce duplicate expenses. The amount ALWAYS comes from
// the policy (never the client), and `paidAt` defaults to now. `period` is optional: it is
// derived from `paidAt` + the policy's frequency unless an earlier period is being recorded.
export class RecordPremiumDto {
  @IsOptional()
  @IsDateString()
  paidAt?: string;

  @IsOptional()
  @IsString()
  @MaxLength(20)
  period?: string;
}

// Additive fields used by the premium schedule (Protect). The original button sends neither.
export class RecordPremiumWithAmountDto extends RecordPremiumDto {
  // A different amount for THIS period only ("paid a different amount", or the amount history).
  @IsOptional()
  @IsNumber({ maxDecimalPlaces: 2 })
  @IsPositive()
  @Max(999999999999.99)
  amount?: number;
}
