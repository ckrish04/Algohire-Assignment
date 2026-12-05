import { Worker } from "bullmq";
import { PostgresRepository, type OutboxEvent } from "./database.js";
import { QUEUE_NAMES, redisConnection, type AdmitCardJob, type ScoringJob } from "./jobs.js";
import { scoreAnswers } from "./scoring.js";

const queueName = process.env.QUEUE_NAME;
if (
  queueName !== QUEUE_NAMES.admitCards &&
  queueName !== QUEUE_NAMES.scoring &&
  queueName !== QUEUE_NAMES.domainEvents
) {
  throw new Error(`QUEUE_NAME must be "${QUEUE_NAMES.admitCards}", "${QUEUE_NAMES.scoring}", or "${QUEUE_NAMES.domainEvents}"`);
}

function requiredDatabaseUrl() {
  const url = process.env.DATABASE_URL;
  if (!url) throw new Error("DATABASE_URL is required for the domain event worker");
  return url;
}

const database = queueName === QUEUE_NAMES.domainEvents
  ? new PostgresRepository(requiredDatabaseUrl())
  : undefined;

const worker = new Worker(queueName, async job => {
  if (queueName === QUEUE_NAMES.admitCards) {
    const data = job.data as AdmitCardJob;
    return {
      applicantId: data.applicantId,
      version: data.version,
      artifactKey: `admit-cards/${data.applicantId}/v${data.version}.pdf`,
      qrPayload: `parikshahub://admit-card/${data.applicantId}/v${data.version}`
    };
  }

  if (queueName === QUEUE_NAMES.domainEvents) {
    const event = job.data as OutboxEvent;
    if (!database) throw new Error("domain event database is unavailable");
    const receipt = await database.consumeOutboxEvent(event.id);
    return { eventId: event.id, ...receipt };
  }

  const data = job.data as ScoringJob;
  return {
    sheetId: data.sheetId,
    ...scoreAnswers(data.answers, {
      answers: data.key,
      keyVersion: data.keyVersion,
      normalizationVersion: data.normalizationVersion,
      shiftMean: data.shiftMean,
      shiftStandardDeviation: data.shiftStandardDeviation,
      overallMean: data.overallMean,
      overallStandardDeviation: data.overallStandardDeviation
    })
  };
}, {
  connection: redisConnection(),
  concurrency: Number(process.env.WORKER_CONCURRENCY || 4)
});

worker.on("completed", job => console.log(JSON.stringify({ event: "job.completed", queue: queueName, jobId: job.id })));
worker.on("failed", (job, error) => console.error(JSON.stringify({
  event: "job.failed",
  queue: queueName,
  jobId: job?.id,
  attemptsMade: job?.attemptsMade,
  error: error.message
})));

const stop = async () => {
  await worker.close();
  await database?.close();
  process.exit(0);
};
process.once("SIGTERM", stop);
process.once("SIGINT", stop);
