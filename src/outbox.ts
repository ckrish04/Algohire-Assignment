import { hashJobIdPart, JobQueues, QUEUE_NAMES } from "./jobs.js";
import type { PostgresRepository } from "./database.js";

export class OutboxDispatcher {
  private stopped = true;
  private running?: Promise<void>;

  constructor(
    private readonly database: PostgresRepository,
    private readonly jobs: JobQueues,
    private readonly pollIntervalMs = 1000
  ) {}

  start() {
    if (this.running) return;
    this.stopped = false;
    this.running = this.run();
  }

  async stop() {
    this.stopped = true;
    await this.running;
    this.running = undefined;
  }

  private async run() {
    while (!this.stopped) {
      try {
        const published = await this.database.dispatchPendingEvents(async event => {
          if (event.eventType === "admit-card.requested") {
            const payload = event.payload as { applicantId?: unknown; version?: unknown; urgent?: unknown };
            if (
              typeof payload.applicantId !== "string" ||
              typeof payload.version !== "number" ||
              !Number.isInteger(payload.version)
            ) {
              throw new Error(`invalid admit-card.requested payload for event ${event.id}`);
            }
            const job = await this.database.getAdmitCardJob(payload.applicantId, payload.version);
            if (!job) return;
            const baseUrl = process.env.PUBLIC_API_URL || "http://localhost:3000";
            const verificationUrl = new URL(
              `/api/admit-cards/verify/${job.verificationToken}`,
              baseUrl
            ).toString();
            await this.jobs.enqueue(
              QUEUE_NAMES.admitCards,
              "generate-admit-card",
              { ...job, urgent: payload.urgent === true, verificationUrl },
              `admit-pdf-${hashJobIdPart(job.applicantId)}-v${job.version}`,
              payload.urgent === true ? 1 : 10
            );
            return;
          }
          await this.jobs.enqueue(
            QUEUE_NAMES.domainEvents,
            "consume-domain-event",
            event,
            `event-${event.id}`
          );
        });
        if (published === 0) await this.pause();
      } catch (error) {
        console.error(JSON.stringify({
          event: "outbox.dispatch.failed",
          error: error instanceof Error ? error.message : String(error)
        }));
        await this.pause();
      }
    }
  }

  private pause() {
    return new Promise<void>(resolve => setTimeout(resolve, this.pollIntervalMs));
  }
}
