import { JobQueues, QUEUE_NAMES } from "./jobs.js";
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
