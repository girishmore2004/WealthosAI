import { Body, Controller, Delete, Get, Param, Patch, Post, Query, UseGuards } from "@nestjs/common";
import { AlertActionDto, AlertSnoozeDto } from "./dto/alert-action.dto";
import { AlertsService } from "./alerts.service";
import { SessionAuthGuard } from "../common/guards/session-auth.guard";
import { CurrentUser } from "../common/decorators/current-user.decorator";
import { User } from "@wealthos/db";

// The bell calls this on every page load; recomputing every rule each time is wasteful, so a refresh
// that finished within this window is reused (stored alerts are returned instead).
const ALERTS_REFRESH_MAX_AGE_MS = 60_000;

@UseGuards(SessionAuthGuard)
@Controller("alerts")
export class AlertsController {
  constructor(private alertsService: AlertsService) {}

  @Get()
  list(@CurrentUser() user: User, @Query("unreadOnly") unreadOnly?: string) {
    return this.alertsService.list(user.id, unreadOnly === "true");
  }

  @Post("refresh")
  refresh(@CurrentUser() user: User) {
    return this.alertsService.refresh(user.id, { maxAgeMs: ALERTS_REFRESH_MAX_AGE_MS });
  }

  @Post("read-all")
  markAllRead(@CurrentUser() user: User) {
    return this.alertsService.markAllRead(user.id);
  }

  // Action Center: press a button on a notification (Paid, Skip, Received, Undo, ...).
  @Post(":id/act")
  act(@CurrentUser() user: User, @Param("id") id: string, @Body() dto: AlertActionDto) {
    return this.alertsService.act(user.id, id, dto.action, { amount: dto.amount, expenseId: dto.expenseId, date: dto.date });
  }

  @Post(":id/snooze")
  snooze(@CurrentUser() user: User, @Param("id") id: string, @Body() dto: AlertSnoozeDto) {
    return this.alertsService.snooze(user.id, id, dto.days);
  }

  @Patch(":id/read")
  markRead(@CurrentUser() user: User, @Param("id") id: string) {
    return this.alertsService.markRead(user.id, id);
  }

  @Delete(":id")
  dismiss(@CurrentUser() user: User, @Param("id") id: string) {
    return this.alertsService.dismiss(user.id, id);
  }
}
