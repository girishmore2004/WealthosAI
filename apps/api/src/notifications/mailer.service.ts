import { Injectable, Logger } from "@nestjs/common";
import { ConfigService } from "@nestjs/config";

export interface MailMessage {
  to: string;
  subject: string;
  text: string;
  html?: string;
}

/**
 * Transactional email for notifications (the digest). Uses the SAME providers and environment
 * variables as login codes: Brevo when BREVO_API_KEY is set, otherwise Resend when RESEND_API_KEY is
 * set. With neither, email is simply off (returns false) — nothing else in the app depends on it.
 */
@Injectable()
export class MailerService {
  private readonly logger = new Logger(MailerService.name);

  constructor(private config: ConfigService) {}

  isConfigured(): boolean {
    return !!(this.config.get<string>("brevo.apiKey") || this.config.get<string>("resend.apiKey"));
  }

  async send(msg: MailMessage): Promise<boolean> {
    const brevoKey = this.config.get<string>("brevo.apiKey");
    const resendKey = this.config.get<string>("resend.apiKey");
    try {
      if (brevoKey) {
        const res = await fetch("https://api.brevo.com/v3/smtp/email", {
          method: "POST",
          headers: { "api-key": brevoKey, "Content-Type": "application/json", accept: "application/json" },
          body: JSON.stringify({
            sender: { name: this.config.get<string>("brevo.senderName") ?? "WealthOS AI", email: this.config.get<string>("brevo.senderEmail") },
            to: [{ email: msg.to }],
            subject: msg.subject,
            textContent: msg.text,
            ...(msg.html ? { htmlContent: msg.html } : {}),
          }),
        });
        if (!res.ok) throw new Error(`Brevo ${res.status}`);
        return true;
      }
      if (resendKey) {
        const res = await fetch("https://api.resend.com/emails", {
          method: "POST",
          headers: { Authorization: `Bearer ${resendKey}`, "Content-Type": "application/json" },
          body: JSON.stringify({ from: this.config.get<string>("resend.fromEmail"), to: msg.to, subject: msg.subject, text: msg.text, ...(msg.html ? { html: msg.html } : {}) }),
        });
        if (!res.ok) throw new Error(`Resend ${res.status}`);
        return true;
      }
      return false;
    } catch (err) {
      this.logger.warn(`Email not sent: ${(err as Error).message}`);
      return false;
    }
  }
}
