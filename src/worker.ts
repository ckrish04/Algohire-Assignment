import { Worker } from "bullmq";
import { JobQueues, QUEUE_NAMES, redisConnection, type AdmitCardJob, type ScoringJob } from "./jobs.js";
import { scoreAnswers } from "./scoring.js";

const queueName = process.env.QUEUE_NAME;
if (queueName !== QUEUE_NAMES.admitCards && queueName !== QUEUE_NAMES.scoring) {
  throw new Error(`QUEUE_NAME must be "${QUEUE_NAMES.admitCards}" or "${QUEUE_NAMES.scoring}"`);
}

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
  process.exit(0);
};
process.once("SIGTERM", stop);
process.once("SIGINT", stop);
