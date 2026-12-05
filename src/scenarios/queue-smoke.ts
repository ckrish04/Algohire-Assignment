import assert from "node:assert/strict";

const api = process.env.API_URL || "http://localhost:3000";

async function post(path: string, body: unknown) {
  const response = await fetch(`${api}${path}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body)
  });
  assert.ok(response.ok || response.status === 202, `${path} returned ${response.status}`);
  return response;
}

async function waitForJob(queue: string, jobId: string) {
  const deadline = Date.now() + 30000;
  while (Date.now() < deadline) {
    const response = await fetch(`${api}/api/jobs/${queue}/${encodeURIComponent(jobId)}`);
    assert.equal(response.status, 200);
    const job = await response.json() as { state: string; result?: any; error?: string };
    if (job.state === "completed") return job;
    if (job.state === "failed") throw new Error(`Job failed: ${job.error}`);
    await new Promise(resolve => setTimeout(resolve, 200));
  }
  throw new Error(`Timed out waiting for ${queue}/${jobId}`);
}

const admitResponse = await post("/api/jobs/admit-cards", { applicantId: "CAND-0001" });
assert.equal(admitResponse.status, 202);
const admitJob = await admitResponse.json() as { jobId: string; queue: string };
const admitResult = await waitForJob(admitJob.queue, admitJob.jobId);
assert.equal(admitResult.result.applicantId, "CAND-0001");
assert.equal(admitResult.result.artifactKey, "admit-cards/CAND-0001/v1.pdf");
const admitRetry = await post("/api/jobs/admit-cards", { applicantId: "CAND-0001" });
assert.equal((await admitRetry.json() as { jobId: string }).jobId, admitJob.jobId);

const scoringResponse = await post("/api/jobs/scoring", {
  sheetId: "SHEET-QUEUE-1",
  answers: [1, 4, 3, 3],
  key: [[2], [2, 4], null, [3, 4]],
  keyVersion: 2,
  normalizationVersion: 3,
  shiftMean: 1,
  shiftStandardDeviation: 2,
  overallMean: 10,
  overallStandardDeviation: 4
});
assert.equal(scoringResponse.status, 202);
const scoringJob = await scoringResponse.json() as { jobId: string; queue: string };
const scoringResult = await waitForJob(scoringJob.queue, scoringJob.jobId);
const scoringRetry = await post("/api/jobs/scoring", {
  sheetId: "SHEET-QUEUE-1",
  answers: [1, 4, 3, 3],
  key: [[2], [2, 4], null, [3, 4]],
  keyVersion: 2,
  normalizationVersion: 3,
  shiftMean: 1,
  shiftStandardDeviation: 2,
  overallMean: 10,
  overallStandardDeviation: 4
});
assert.equal((await scoringRetry.json() as { jobId: string }).jobId, scoringJob.jobId);
const correctedScoring = await post("/api/jobs/scoring", {
  sheetId: "SHEET-QUEUE-1",
  answers: [1, 4, 3, 4],
  key: [[2], [2, 4], null, [3, 4]],
  keyVersion: 2,
  normalizationVersion: 3,
  shiftMean: 1,
  shiftStandardDeviation: 2,
  overallMean: 10,
  overallStandardDeviation: 4
});
assert.notEqual((await correctedScoring.json() as { jobId: string }).jobId, scoringJob.jobId);
assert.deepEqual(scoringResult.result, {
  sheetId: "SHEET-QUEUE-1",
  raw: 2.75,
  normalised: 13.5,
  wrong: 1,
  keyVersion: 2,
  normalizationVersion: 3
});

console.log("queue smoke: admit-card and scoring workers completed with checked results");
