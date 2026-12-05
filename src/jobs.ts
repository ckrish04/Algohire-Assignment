import { createHash } from "node:crypto";
import { Queue } from "bullmq";
import type { ConnectionOptions } from "bullmq";

export const QUEUE_NAMES = {
  admitCards: "admit-cards",
  scoring: "scoring",
  domainEvents: "domain-events"
} as const;

export type QueueName = typeof QUEUE_NAMES[keyof typeof QUEUE_NAMES];

export function hashJobIdPart(value: string) {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

export type AdmitCardJob = {
  applicantId: string;
  candidateName: string;
  centreId: string;
  shift: number;
  version: number;
  verificationToken: string;
  verificationUrl: string;
  photoUrl?: string;
};

export type ScoringJob = {
  sheetId: string;
  answers: number[];
  key: (number[] | null)[];
  keyVersion: number;
  normalizationVersion: number;
  shiftMean: number;
  shiftStandardDeviation: number;
  overallMean: number;
  overallStandardDeviation: number;
};

export function scoringJobId(job: ScoringJob) {
  const content = JSON.stringify([
    job.sheetId,
    job.answers,
    job.key,
    job.keyVersion,
    job.normalizationVersion,
    job.shiftMean,
    job.shiftStandardDeviation,
    job.overallMean,
    job.overallStandardDeviation
  ]);
  const digest = createHash("sha256").update(content).digest("hex");
  return `score-${hashJobIdPart(job.sheetId)}-k${job.keyVersion}-n${job.normalizationVersion}-${digest}`;
}

export function redisConnection(): ConnectionOptions {
  const url = new URL(process.env.REDIS_URL || "redis://127.0.0.1:6379");
  return {
    host: url.hostname,
    port: Number(url.port || 6379),
    username: url.username || undefined,
    password: url.password || undefined,
    db: url.pathname.length > 1 ? Number(url.pathname.slice(1)) : 0,
    maxRetriesPerRequest: null
  };
}

export class JobQueues {
  private queues = new Map<QueueName, Queue>();

  private queue(name: QueueName) {
    let queue = this.queues.get(name);
    if (!queue) {
      queue = new Queue(name, { connection: redisConnection() });
      this.queues.set(name, queue);
    }
    return queue;
  }

  async enqueue(name: QueueName, task: string, data: object, jobId: string, priority = 10) {
    const job = await this.queue(name).add(task, data, {
      jobId,
      priority,
      attempts: 5,
      backoff: { type: "exponential", delay: 1000 },
      removeOnComplete: false,
      removeOnFail: false
    });
    return { jobId: job.id, queue: name };
  }

  async get(name: QueueName, jobId: string) {
    const job = await this.queue(name).getJob(jobId);
    if (!job) return undefined;
    return {
      jobId: job.id,
      queue: name,
      state: await job.getState(),
      result: job.returnvalue,
      error: job.failedReason,
      attemptsMade: job.attemptsMade
    };
  }

  async close() {
    await Promise.all([...this.queues.values()].map(queue => queue.close()));
    this.queues.clear();
  }
}
