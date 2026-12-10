import { IsBoolean, IsEnum, IsIn, IsInt, IsOptional, Max, Min } from "class-validator";
import { DigestFrequency, Theme, AppLanguage } from "@wealthos/db";

export class UpdateSettingsDto {
  @IsOptional()
  @IsBoolean()
  notifyEmail?: boolean;

  @IsOptional()
  @IsEnum(DigestFrequency)
  digestFrequency?: DigestFrequency;

  @IsOptional()
  @IsEnum(Theme)
  theme?: Theme;

  @IsOptional()
  @IsEnum(AppLanguage)
  language?: AppLanguage;

  // Default offered when a new schedule is set up: ASK (notify me, I confirm) or AUTO.
  @IsOptional()
  @IsIn(["ASK", "AUTO"])
  defaultScheduleMode?: "ASK" | "AUTO";

  // How many days before a due date the reminder appears.
  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(14)
  reminderDaysBefore?: number;
}
