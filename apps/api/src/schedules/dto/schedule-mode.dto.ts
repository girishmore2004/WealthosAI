import { IsIn, IsInt, IsOptional, Max, Min } from "class-validator";

// PUT /schedules/goals/:id/mode — monthly plan handling for a goal (emergency fund included).
export class GoalPlanModeDto {
  @IsIn(["OFF", "ASK", "AUTO"])
  mode!: "OFF" | "ASK" | "AUTO";

  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(28)
  contributionDay?: number;
}

// PUT /schedules/recurring/:type/:id/mode — recurring income / expense: AUTO posts each occurrence
// (the existing behaviour), ASK waits for the user's confirmation.
export class RecurringModeDto {
  @IsIn(["ASK", "AUTO"])
  mode!: "ASK" | "AUTO";
}
