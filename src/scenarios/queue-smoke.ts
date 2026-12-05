import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import QRCode from "qrcode";
import { QUEUE_NAMES } from "../jobs.js";
import { getControllerToken, scenarioHeaders } from "./live-api.js";

const api = process.env.API_URL || "http://localhost:3000";
const token = getControllerToken();

async function post(path: string, body: unknown) {
  const response = await fetch(`${api}${path}`, {
    method: "POST",
    headers: scenarioHeaders(token),
    body: JSON.stringify(body)
  });
  assert.ok(response.ok || response.status === 202, `${path} returned ${response.status}`);
  return response;
}

function queryDatabase(sql: string) {
  const result = spawnSync("docker", [
    "compose", "exec", "-T", "postgres", "psql",
    "-U", "parikshahub", "-d", "parikshahub", "-Atc", sql
  ], { encoding: "utf8" });
  if (result.error) throw result.error;
  assert.equal(result.status, 0, "could not query PostgreSQL");
  return result.stdout.trim();
}

function restartApi() {
  const result = spawnSync("docker", ["compose", "restart", "api"], { stdio: "inherit" });
  if (result.error) throw result.error;
  assert.equal(result.status, 0, "docker compose restart api failed");
}

async function waitForApi() {
  const deadline = Date.now() + 30000;
  while (Date.now() < deadline) {
    try {
      const response = await fetch(`${api}/api/health`);
      if (response.ok) return;
    } catch (error) {
      if (!(error instanceof TypeError)) throw error;
    }
    await new Promise(resolve => setTimeout(resolve, 200));
  }
  throw new Error("API did not recover after restart");
}

async function waitForJob(queue: string, jobId: string) {
  const deadline = Date.now() + 30000;
  while (Date.now() < deadline) {
    const response = await fetch(`${api}/api/jobs/${queue}/${encodeURIComponent(jobId)}`, {
      headers: scenarioHeaders(token)
    });
    if (response.status === 404) {
      await new Promise(resolve => setTimeout(resolve, 200));
      continue;
    }
    assert.equal(response.status, 200);
    const job = await response.json() as { state: string; result?: any; error?: string };
    if (job.state === "completed") return job;
    if (job.state === "failed") throw new Error(`Job failed: ${job.error}`);
    await new Promise(resolve => setTimeout(resolve, 200));
  }
  throw new Error(`Timed out waiting for ${queue}/${jobId}`);
}

const applicantId = `QUEUE-${randomUUID()}`;
const application = await post("/api/applications", {
  id: applicantId,
  name: "Queue scenario candidate",
  phone: "+14155550124",
  districtPreferences: ["North", "South", "Central"]
});
assert.equal(application.status, 201);
const payment = await post(`/api/payments/${applicantId}/callback`, { gatewayId: `GW-${applicantId}` });
assert.equal(payment.status, 200);
const allocation = await post("/api/allocate", {});
assert.equal(allocation.status, 200);

const admitResponse = await post("/api/jobs/admit-cards", { applicantId });
assert.equal(admitResponse.status, 202);
const admitJob = await admitResponse.json() as { jobId: string; queue: string };
const admitResult = await waitForJob(admitJob.queue, admitJob.jobId);
assert.equal(admitResult.result.applicantId, applicantId);
assert.match(admitResult.result.artifactKey, /^admit-cards\/[a-f0-9]+\/v1\.pdf$/);
const cardResponse = await fetch(`${api}/api/admit-cards/${applicantId}`, {
  headers: scenarioHeaders(token)
});
assert.equal(cardResponse.status, 200);
const card = await cardResponse.json() as { status: string; version: number; pdfUrl: string };
assert.equal(card.status, "ready");
assert.equal(card.version, 1);
const pdfResponse = await fetch(`${api}${card.pdfUrl}`, { headers: scenarioHeaders(token) });
assert.equal(pdfResponse.status, 200);
assert.match(pdfResponse.headers.get("content-type") || "", /application\/pdf/);
assert.equal(Buffer.from(await pdfResponse.arrayBuffer()).subarray(0, 4).toString(), "%PDF");
const oldToken = queryDatabase(
  `SELECT verification_token::text FROM admit_cards WHERE applicant_id = '${applicantId}'`
);
assert.deepEqual(
  await (await fetch(`${api}/api/admit-cards/verify/${oldToken}`)).json(),
  { valid: true }
);

const photoUrl = await QRCode.toDataURL("replacement-photo");
const photoUpdate = await post("/api/admit-cards/photograph", { applicantId, photoUrl });
assert.equal(photoUpdate.status, 202);
assert.deepEqual(
  await (await fetch(`${api}/api/admit-cards/verify/${oldToken}`)).json(),
  { valid: false }
);
const updatedCardStatus = await fetch(`${api}/api/admit-cards/${applicantId}`, {
  headers: scenarioHeaders(token)
});
assert.ok(updatedCardStatus.status === 200 || updatedCardStatus.status === 202);
const updatedCard = await updatedCardStatus.json() as { status: string; version: number; jobId?: string };
assert.equal(updatedCard.version, 2);
if (updatedCardStatus.status === 202) {
  assert.ok(updatedCard.jobId);
  const reissuedResult = await waitForJob(QUEUE_NAMES.admitCards, updatedCard.jobId);
  assert.equal(reissuedResult.result.version, 2);
} else {
  assert.equal(updatedCard.status, "ready");
}
const newToken = queryDatabase(
  `SELECT verification_token::text FROM admit_cards WHERE applicant_id = '${applicantId}'`
);
assert.deepEqual(
  await (await fetch(`${api}/api/admit-cards/verify/${newToken}`)).json(),
  { valid: true }
);
const admitRetry = await post("/api/jobs/admit-cards", { applicantId });
assert.equal(admitRetry.status, 200);
assert.equal((await admitRetry.json() as { version: number }).version, 2);
restartApi();
await waitForApi();
const cardAfterRestart = await fetch(`${api}/api/admit-cards/${applicantId}`, {
  headers: scenarioHeaders(token)
});
assert.equal(cardAfterRestart.status, 200);
const persistedCard = await cardAfterRestart.json() as { status: string; version: number; pdfUrl: string };
assert.equal(persistedCard.status, "ready");
assert.equal(persistedCard.version, 2);
const persistedPdf = await fetch(`${api}${persistedCard.pdfUrl}`, { headers: scenarioHeaders(token) });
assert.equal(persistedPdf.status, 200);
assert.equal(Buffer.from(await persistedPdf.arrayBuffer()).subarray(0, 4).toString(), "%PDF");
assert.deepEqual(
  await (await fetch(`${api}/api/admit-cards/verify/${newToken}`)).json(),
  { valid: true }
);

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

console.log("queue smoke: PDF cards, QR invalidation, API restart persistence, and scoring jobs passed");
