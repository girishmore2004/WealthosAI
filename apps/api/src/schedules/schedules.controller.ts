import { BadRequestException, Body, Controller, Get, Param, Post, Put, UseGuards } from "@nestjs/common";
import { User } from "@wealthos/db";
import { SessionAuthGuard } from "../common/guards/session-auth.guard";
import { RateLimitGuard } from "../common/guards/rate-limit.guard";
import { RateLimit } from "../common/decorators/rate-limit.decorator";
import { CurrentUser } from "../common/decorators/current-user.decorator";
import { ScheduleRunnerService } from "./schedule-runner.service";
import { RecurrenceGeneratorService } from "../common/recurrence/recurrence-generator.service";
import { GoalPlanModeDto, RecurringModeDto } from "./dto/schedule-mode.dto";

@UseGuards(SessionAuthGuard, RateLimitGuard)
@Controller("schedules")
export class SchedulesController {
  constructor(
    private runner: ScheduleRunnerService,
    private recurrence: RecurrenceGeneratorService,
  ) {}

  // Every schedule with its mode (Settings → Schedules) and everything due in the next 14 days.
  @RateLimit(300, 3600)
  @Get("overview")
  overview(@CurrentUser() user: User) {
    return this.runner.overview(user.id);
  }

  // Run my AUTO schedules now (the nightly job does this for everyone).
  @RateLimit(60, 3600)
  @Post("run")
  run(@CurrentUser() user: User) {
    return this.runner.runForUser(user.id);
  }

  @RateLimit(60, 3600)
  @Put("goals/:id/mode")
  goalMode(@CurrentUser() user: User, @Param("id") id: string, @Body() dto: GoalPlanModeDto) {
    return this.runner.setGoalMode(user.id, id, dto.mode, dto.contributionDay);
  }

  @RateLimit(60, 3600)
  @Put("recurring/:type/:id/mode")
  recurringMode(@CurrentUser() user: User, @Param("type") type: string, @Param("id") id: string, @Body() dto: RecurringModeDto) {
    const sourceType = type.toUpperCase();
    if (sourceType !== "INCOME" && sourceType !== "EXPENSE") throw new BadRequestException("type must be income or expense");
    return this.recurrence.setAskFirst(user.id, sourceType, id, dto.mode === "ASK");
  }
}
