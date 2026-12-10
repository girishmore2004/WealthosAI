import { Module } from "@nestjs/common";
import { AlertsModule } from "../alerts/alerts.module";
import { MailerService } from "./mailer.service";
import { DigestService } from "./digest.service";
import { NotificationsController } from "./notifications.controller";

@Module({
  imports: [AlertsModule],
  controllers: [NotificationsController],
  providers: [MailerService, DigestService],
  exports: [MailerService],
})
export class NotificationsModule {}
