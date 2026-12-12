import { Injectable, Logger, OnModuleDestroy, OnModuleInit } from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import { Queue, Worker } from "bullmq";
import Redis from "ioredis";
import { attachBullErrorLogging, createAiQueueConnection } from "../ai/ops/ai-queue.connection";
import { ScheduleRunnerService } from "./schedule-runner.service";

export const SCHEDULE_QUEUE_NAME = "money-schedules";

// Nightly AUTO run for premiums, SIP instalments and goal plans at 03:30 IST — half an hour after
// the existing recurring income/expense job (03:00), which is left untouched. Same pattern and the
// same fail-soft rule as RecurrenceSchedulerService: without Redis the API still boots, and every
// schedule still runs on demand when the user opens the app (POST /schedules/run, alerts refresh).
@Injectable()
export class ScheduleJobsService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(ScheduleJobsService.name);
  private queue: Queue | null = null;
  private worker: Worker | null = null;
  private connections: Redis[] = [];

  constructor(
    private config: ConfigService,
    private runner: ScheduleRunnerService,
  ) {}

  onModuleInit(): void {
    // Register the repeating job in the background: the API starts answering requests right away
    // instead of waiting on Redis round-trips at boot. The job itself and its timing are unchanged.
    void this.registerRepeatingJob();
  }

  private async registerRepeatingJob() {
    try {
      const redisUrl = this.config.get<string>("redisUrl");
      if (!redisUrl) {
        this.logger.warn("No redisUrl configured — nightly schedule run disabled (on-demand runs still work).");
        return;
      }
      const qConn = createAiQueueConnection(redisUrl);
      const wConn = createAiQueueConnection(redisUrl);
      this.connections = [qConn, wConn];
      this.queue = attachBullErrorLogging(new Queue(SCHEDULE_QUEUE_NAME, { connection: qConn }), "Queue schedules");
      await this.queue.add(
        "nightly-run",
        {},
        {
          repeat: { pattern: "30 3 * * *", tz: "Asia/Kolkata" },
          jobId: "money-schedules-nightly",
          removeOnComplete: { count: 30 },
          removeOnFail: { count: 30 },
        },
      );
      this.worker = new Worker(
        SCHEDULE_QUEUE_NAME,
        async () => {
          const r = await this.runner.runAll();
          this.logger.log(`Schedule run complete: ${r.posted} item(s) recorded for ${r.users} user(s).`);
        },
        { connection: wConn, concurrency: 1 },
      );
      attachBullErrorLogging(this.worker, "Worker schedules");
      this.logger.log("Nightly schedule run scheduled (03:30 IST).");
    } catch (err) {
      this.logger.warn(`Failed to set up the nightly schedule run, continuing without it: ${(err as Error).message}`);
    }
  }

  async onModuleDestroy() {
    await this.worker?.close();
    await this.queue?.close();
    for (const c of this.connections) c.disconnect();
  }
}
