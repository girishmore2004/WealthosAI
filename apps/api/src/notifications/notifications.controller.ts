import { BadRequestException, Controller, Post, UseGuards } from "@nestjs/common";
import { User } from "@wealthos/db";
import { SessionAuthGuard } from "../common/guards/session-auth.guard";
import { RateLimitGuard } from "../common/guards/rate-limit.guard";
import { RateLimit } from "../common/decorators/rate-limit.decorator";
import { CurrentUser } from "../common/decorators/current-user.decorator";
import { DigestService } from "./digest.service";
import { MailerService } from "./mailer.service";

@UseGuards(SessionAuthGuard, RateLimitGuard)
@Controller("notifications")
export class NotificationsController {
  constructor(
    private digest: DigestService,
    private mailer: MailerService,
  ) {}

  // Settings → "Send me a test digest now".
  @RateLimit(3, 3600)
  @Post("digest/test")
  async test(@CurrentUser() user: User) {
    if (!this.mailer.isConfigured()) throw new BadRequestException("Email is not set up on this server (needs BREVO_API_KEY or RESEND_API_KEY).");
    const sent = await this.digest.sendFor(user.id, user.email, user.name, { force: true });
    if (!sent) throw new BadRequestException("The email could not be sent. Check the email provider settings.");
    return { sent: true, to: user.email };
  }
}
