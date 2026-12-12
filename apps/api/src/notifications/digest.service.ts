import { Injectable, Logger, OnModuleDestroy, OnModuleInit } from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import { Queue, Worker } from "bullmq";
import Redis from "ioredis";
import { attachBullErrorLogging, createAiQueueConnection } from "../ai/ops/ai-queue.connection";
import { PrismaService } from "../prisma/prisma.service";
import { AlertsService } from "../alerts/alerts.service";
import { MailerService } from "./mailer.service";

const QUEUE = "email-digest";
const esc = (s: string) => s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c] as string);

/**
 * Email digest (gap #10): honours the existing Settings → Notifications switches that were stored but
 * never used. Users with "Email notifications" on get, at 07:30 IST, a short summary of what needs
 * their confirmation and what is due — DAILY every day, WEEKLY on Mondays, OFF never. Read-only: it
 * lists notifications, it never records or changes anything. Demo accounts are never emailed.
 * Fail-soft like the other jobs: no Redis or no email provider simply means no digest.
 */
@Injectable()
export class DigestService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(DigestService.name);
  private queue: Queue | null = null;
  private worker: Worker | null = null;
  private connections: Redis[] = [];

  constructor(
    private config: ConfigService,
    private prisma: PrismaService,
    private alerts: AlertsService,
    private mailer: MailerService,
  ) {}

  onModuleInit(): void {
    // Register the repeating job in the background: the API starts answering requests right away
    // instead of waiting on Redis round-trips at boot. The job itself and its timing are unchanged.
    void this.registerRepeatingJob();
  }

  private async registerRepeatingJob() {
    try {
      const redisUrl = this.config.get<string>("redisUrl");
      if (!redisUrl || !this.mailer.isConfigured()) {
        this.logger.log("Email digest disabled (needs Redis and an email provider).");
        return;
      }
      const q = createAiQueueConnection(redisUrl);
      const w = createAiQueueConnection(redisUrl);
      this.connections = [q, w];
      this.queue = attachBullErrorLogging(new Queue(QUEUE, { connection: q }), "Queue digest");
      await this.queue.add("daily", {}, { repeat: { pattern: "30 7 * * *", tz: "Asia/Kolkata" }, jobId: "email-digest-daily", removeOnComplete: { count: 30 }, removeOnFail: { count: 30 } });
      this.worker = new Worker(QUEUE, async () => this.runAll(), { connection: w, concurrency: 1 });
      attachBullErrorLogging(this.worker, "Worker digest");
    } catch (err) {
      this.logger.warn(`Email digest not scheduled: ${(err as Error).message}`);
    }
  }

  async onModuleDestroy() {
    await this.worker?.close();
    await this.queue?.close();
    for (const c of this.connections) c.disconnect();
  }

  private isDemo(email: string) {
    const list = this.config.get<string[]>("demoLoginEmails") ?? ["demo@wealthos.ai"];
    return list.includes(email.toLowerCase());
  }

  async runAll(now: Date = new Date()) {
    const istDay = new Date(now.getTime() + 5.5 * 3600 * 1000).getUTCDay(); // 1 = Monday in IST
    const rows = await this.prisma.client.userSettings.findMany({
      where: { notifyEmail: true, digestFrequency: istDay === 1 ? { in: ["DAILY", "WEEKLY"] } : "DAILY" },
      select: { userId: true, user: { select: { email: true, name: true } } },
    });
    let sent = 0;
    for (const r of rows) {
      if (!r.user?.email || this.isDemo(r.user.email)) continue;
      try {
        if (await this.sendFor(r.userId, r.user.email, r.user.name)) sent++;
      } catch (err) {
        this.logger.warn(`Digest failed for ${r.userId}: ${(err as Error).message}`);
      }
    }
    this.logger.log(`Email digest: ${sent} sent of ${rows.length} eligible.`);
    return { eligible: rows.length, sent };
  }

  /** Build and send one user's digest. Returns false when there is nothing worth emailing. */
  async sendFor(userId: string, email: string, name?: string | null, opts: { force?: boolean } = {}) {
    const list = await this.alerts.refresh(userId);
    const confirm = list.filter((a) => a.actionKind && !["REMINDER", "UNDO_PREMIUM", "UNDO_SIP", "UNDO_GOAL", "COACH_NUDGE"].includes(a.actionKind));
    const other = list.filter((a) => !confirm.includes(a)).slice(0, 10);
    if (!opts.force && confirm.length === 0 && other.length === 0) return false;
    const web = this.config.get<string>("webUrl") ?? "";
    const line = (a: { title: string; message: string }) => `• ${a.title} — ${a.message}`;
    const text = [
      `Hi${name ? ` ${name}` : ""},`,
      "",
      confirm.length ? `Waiting for your OK (${confirm.length}):` : "Nothing is waiting for your confirmation.",
      ...confirm.slice(0, 15).map(line),
      "",
      other.length ? "Updates:" : "",
      ...other.map(line),
      "",
      `Open the Action Center: ${web}/dashboard`,
      "You get this because email notifications are on in Settings. Turn them off there any time.",
    ].join("\n");
    const li = (a: { title: string; message: string }) => `<li><strong>${esc(a.title)}</strong><br><span style="color:#64748B">${esc(a.message)}</span></li>`;
    const html = `<div style="font-family:-apple-system,Segoe UI,sans-serif;max-width:560px;color:#172033">
<p>Hi${name ? ` ${esc(name)}` : ""},</p>
<h3 style="margin:16px 0 8px">${confirm.length ? `Waiting for your OK (${confirm.length})` : "Nothing is waiting for your confirmation"}</h3>
<ul style="padding-left:18px">${confirm.slice(0, 15).map(li).join("")}</ul>
${other.length ? `<h3 style="margin:16px 0 8px">Updates</h3><ul style="padding-left:18px">${other.map(li).join("")}</ul>` : ""}
<p><a href="${esc(web)}/dashboard" style="background:#2563EB;color:#fff;padding:10px 16px;border-radius:8px;text-decoration:none">Open the Action Center</a></p>
<p style="font-size:12px;color:#64748B">You get this because email notifications are on in WealthOS settings.</p></div>`;
    return this.mailer.send({ to: email, subject: confirm.length ? `WealthOS: ${confirm.length} item(s) need your OK` : "WealthOS: your money update", text, html });
  }
}
