import { Worker } from "bullmq";
import { PostgresRepository, type OutboxEvent } from "./database.js";
import { hashJobIdPart, QUEUE_NAMES, redisConnection, type AdmitCardJob, type ScoringJob } from "./jobs.js";
import { scoreAnswers } from "./scoring.js";
import { generateAdmitCardPdf } from "./admit-card-pdf.js";
import { ObjectStorage } from "./object-storage.js";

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
  if (!url) throw new Error(`DATABASE_URL is required for the ${queueName} worker`);
  return url;
}

const database = queueName === QUEUE_NAMES.domainEvents || queueName === QUEUE_NAMES.admitCards
  ? new PostgresRepository(requiredDatabaseUrl())
  : undefined;
const storage = queueName === QUEUE_NAMES.admitCards ? new ObjectStorage() : undefined;

if (database) await database.migrate();
if (storage) await storage.ensureBucket();

const admitCardTestDelay = queueName === QUEUE_NAMES.admitCards
  ? Number(process.env.ADMIT_CARD_TEST_DELAY_MS || 0)
  : 0;
if (!Number.isInteger(admitCardTestDelay) || admitCardTestDelay < 0 || admitCardTestDelay > 60000) {
  throw new Error("ADMIT_CARD_TEST_DELAY_MS must be an integer from 0 to 60000");
}

const worker = new Worker(queueName, async job => {
  if (queueName === QUEUE_NAMES.admitCards) {
    const data = job.data as AdmitCardJob;
    if (!database || !storage) throw new Error("admit-card dependencies are unavailable");
    if (admitCardTestDelay > 0) {
      await new Promise(resolve => setTimeout(resolve, admitCardTestDelay));
    }
    const pdf = await generateAdmitCardPdf(data);
    const pdfKey = `admit-cards/${hashJobIdPart(data.applicantId)}/v${data.version}.pdf`;
    await storage.put(pdfKey, pdf, "application/pdf");
    const card = await database.completeAdmitCard(data.applicantId, data.version, pdfKey);
    return {
      applicantId: data.applicantId,
      version: data.version,
      artifactKey: pdfKey,
      pdfUrl: card?.pdfUrl,
      stale: !card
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
worker.on("failed", (job, error) => {
  if (
    queueName !== QUEUE_NAMES.admitCards ||
    !database ||
    !job ||
    job.attemptsMade < (job.opts.attempts || 1)
  ) return;
  const data = job.data as Partial<AdmitCardJob>;
  if (typeof data.applicantId !== "string" || !Number.isInteger(data.version)) return;
  void database.failAdmitCard(data.applicantId, Number(data.version), error.message).catch(failure => {
    console.error(JSON.stringify({
      event: "admit-card.status-update.failed",
      applicantId: data.applicantId,
      version: data.version,
      error: failure instanceof Error ? failure.message : String(failure)
    }));
  });
});

const stop = async () => {
  await worker.close();
  await database?.close();
  storage?.close();
  process.exit(0);
};
process.once("SIGTERM", stop);
process.once("SIGINT", stop);
