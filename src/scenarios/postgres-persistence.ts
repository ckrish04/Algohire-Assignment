import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { v4 as uuid } from "uuid";
import { getControllerToken, scenarioHeaders } from "./live-api.js";

const api = process.env.API_URL || "http://localhost:3000";
const token = getControllerToken();
const applicantId = `PERSIST-${uuid()}`;
const centreId = `PERSIST-CENTRE-${uuid()}`;
const district = `PERSIST-DISTRICT-${uuid()}`;

function composeRestartApi() {
  const result = spawnSync("docker", ["compose", "restart", "api"], { stdio: "inherit" });
  if (result.error) throw result.error;
  assert.equal(result.status, 0, "docker compose restart api failed");
}

function outboxStatus() {
  const result = spawnSync("docker", [
    "compose", "exec", "-T", "postgres", "psql",
    "-U", "parikshahub",
    "-d", "parikshahub",
    "-Atc", `SELECT count(*)::text || '|' ||
      count(*) FILTER (WHERE published_at IS NOT NULL)::text || '|' ||
      count(*) FILTER (WHERE id IN (SELECT event_id FROM processed_events))::text
      FROM outbox_events WHERE aggregate_id = '${applicantId}'`
  ], { encoding: "utf8" });
  if (result.error) throw result.error;
  assert.equal(result.status, 0, "could not query the PostgreSQL outbox");
  return result.stdout.trim();
}

function outboxEventIds() {
  const result = spawnSync("docker", [
    "compose", "exec", "-T", "postgres", "psql",
    "-U", "parikshahub",
    "-d", "parikshahub",
    "-Atc", `SELECT id FROM outbox_events WHERE aggregate_id = '${applicantId}' ORDER BY occurred_at, id`
  ], { encoding: "utf8" });
  if (result.error) throw result.error;
  assert.equal(result.status, 0, "could not read PostgreSQL outbox event IDs");
  return result.stdout.trim().split(/\r?\n/).filter(Boolean);
}

function resultHandlerCount(revision: number) {
  return queryDatabase(
    `SELECT count(*) FROM processed_events
     WHERE event_type = 'result.revised' AND event_version = 1
       AND handler_name = 'result-read-model'
       AND event_id IN (
         SELECT id FROM outbox_events
         WHERE event_type = 'result.revised' AND aggregate_id = '${revision}'
       )`
  );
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

function persistedSeat() {
  return queryDatabase(
    `SELECT centre_id || '|' || shift::text || '|' || version::text
     FROM seat_allocations WHERE applicant_id = '${applicantId}'`
  );
}

function enqueueDuplicate(eventId: string) {
  const duplicateJobId = `redelivery-${eventId}`;
  const script = [
    'import { Queue } from "bullmq";',
    'const queue = new Queue("domain-events", { connection: { host: "redis", port: 6379, maxRetriesPerRequest: null } });',
    "try {",
    `  await queue.add("consume-domain-event", { id: "${eventId}" }, { jobId: "${duplicateJobId}" });`,
    "} finally {",
    "  await queue.close();",
    "}"
  ].join("\n");
  const result = spawnSync("docker", [
    "compose", "exec", "-T", "api", "node", "--input-type=module", "-e", script
  ], { encoding: "utf8" });
  if (result.error) throw result.error;
  assert.equal(result.status, 0, `could not enqueue duplicate event ${eventId}`);
  return duplicateJobId;
}

async function post(path: string, body: unknown) {
  const response = await fetch(`${api}${path}`, {
    method: "POST",
    headers: scenarioHeaders(token),
    body: JSON.stringify(body)
  });
  assert.ok(response.ok, `${path} returned ${response.status}`);
  return response.json() as Promise<Record<string, unknown>>;
}

const created = await post("/api/applications", {
  id: applicantId,
  name: "PostgreSQL persistence scenario",
  phone: "+14155550125",
  districtPreferences: [district]
});
assert.equal(created.id, applicantId);
await post("/api/centres", {
  id: centreId,
  district,
  seats: 10,
  groundFloorSeats: 10,
  scribeSeats: 10
});

const paymentResults = await Promise.all([
  post(`/api/payments/${applicantId}/callback`, { gatewayId: `GW-${applicantId}` }),
  post(`/api/payments/${applicantId}/callback`, { gatewayId: `GW-${applicantId}` })
]);
assert.deepEqual(paymentResults.map(result => result.idempotent).sort(), [false, true]);
const objectionResults = await Promise.all([
  post("/api/objections", { applicantId, question: 17 }),
  post("/api/objections", { applicantId, question: 17 })
]);
assert.equal(objectionResults[0].id, objectionResults[1].id);
assert.deepEqual(objectionResults.map(result => result.duplicate).sort(), [false, true]);
const objectionId = String(objectionResults[0].id);
const refundResults = await Promise.all([
  post(`/api/objections/${objectionId}/decide`, { status: "upheld" }),
  post(`/api/objections/${objectionId}/decide`, { status: "upheld" })
]);
assert.equal(refundResults[0].refundId, refundResults[1].refundId);
assert.deepEqual(refundResults.map(result => result.idempotent).sort(), [false, true]);
assert.equal(queryDatabase(`SELECT count(*) FROM objection_payments WHERE objection_id = '${objectionId}'`), "1");
assert.equal(queryDatabase(`SELECT count(*) FROM objection_refunds WHERE objection_id = '${objectionId}'`), "1");
const allocation = await post("/api/allocate", {});
const assigned = (allocation.seats as Array<{ applicantId: string; centreId: string; shift: number }>)
  .find(seat => seat.applicantId === applicantId);
assert.equal(assigned?.centreId, centreId);
const cancellation = await post(`/api/centres/${centreId}/cancel`, {});
assert.equal(cancellation.moved, 1);
const seatBeforeRestart = persistedSeat();
assert.ok(seatBeforeRestart);
assert.notEqual(seatBeforeRestart.split("|")[0], centreId);

const shift = assigned?.shift;
assert.ok(shift);
const keyVersion = Number(queryDatabase(
  `SELECT COALESCE(MAX(version), 0) + 1 FROM answer_keys WHERE shift = ${shift}`
));
const key = await post("/api/answer-keys", {
  shift,
  version: keyVersion,
  answers: [[1], [2]]
});
assert.equal(key.version, keyVersion);
const normalizationVersion = Number(queryDatabase(
  "SELECT COALESCE(MAX(version), 0) + 1 FROM normalization_versions"
));
const normalization = await post("/api/normalization-versions", {
  version: normalizationVersion,
  parameters: [1, 2, 3].map(normalizationShift => ({
    shift: normalizationShift,
    shiftMean: 0,
    shiftStandardDeviation: 1,
    overallMean: 10,
    overallStandardDeviation: 1
  }))
});
assert.equal(normalization.version, normalizationVersion);
const sheetId = `PERSIST-SHEET-${uuid()}`;
const uploadKey = `PERSIST-UPLOAD-${uuid()}`;
const scanBatchId = `PERSIST-BATCH-${uuid()}`;
const sheet = await post("/api/scans/batches", {
  batchId: scanBatchId,
  totalItems: 1,
  sheets: [{ sheetId, uploadKey, applicantId, shift, answers: [1, 0] }]
});
assert.equal((sheet.batch as Record<string, unknown>).status, "completed");
assert.equal((sheet.items as Array<Record<string, unknown>>)[0].duplicate, false);
const resumedBatch = await post("/api/scans/batches", {
  batchId: scanBatchId,
  totalItems: 1,
  sheets: [{ sheetId: `IGNORED-${uuid()}`, uploadKey, applicantId, shift, answers: [0, 0] }]
});
assert.equal((resumedBatch.items as Array<Record<string, unknown>>)[0].duplicate, true);
assert.equal(queryDatabase(`SELECT count(*) FROM scan_batch_items WHERE batch_id = '${scanBatchId}'`), "1");
const duplicateSheet = await post("/api/sheets/upload", {
  sheetId: `IGNORED-${uuid()}`, uploadKey, applicantId, shift, answers: [0, 0]
});
assert.equal(duplicateSheet.duplicate, true);
assert.equal(duplicateSheet.sheetId, sheetId);
const attendance = await post("/api/attendance/reconcile", {
  shift,
  presentApplicantIds: [applicantId]
});
assert.equal(queryDatabase(
  `SELECT status FROM attendance_records WHERE applicant_id = '${applicantId}' AND shift = ${shift}`
), "present");
assert.ok(Number(attendance.absent) >= 0);
const reviewedSheet = await post(`/api/sheets/${sheetId}/review`, { answers: [1, 2] });
assert.equal(reviewedSheet.status, "pending");
const scoring = await post("/api/score", {});
assert.ok(Number(scoring.scored) >= 1);
const priorPublication = queryDatabase("SELECT published::text || '|' || revision::text FROM result_state WHERE id = 1");
const [alreadyPublished, priorRevisionText] = priorPublication.split("|");
let publication: Record<string, unknown> = {
  published: alreadyPublished === "true",
  revision: Number(priorRevisionText)
};
if (alreadyPublished !== "true") {
  await post("/api/results/schedule", { publishMinute: "2020-01-01T00:00:00.000Z" });
  publication = await post("/api/results/publish", {});
}
assert.equal(publication.published, true);
const revision = await post("/api/results/revise", { reason: "persistence scenario correction" });
assert.equal(revision.revision, Number(publication.revision) + 1);
const resultBeforeRestart = await fetch(`${api}/api/results/${applicantId}`, {
  headers: scenarioHeaders(token)
});
assert.ok(resultBeforeRestart.ok);
const persistedResult = await resultBeforeRestart.json() as Record<string, unknown>;
assert.equal(persistedResult.sheetId, sheetId);
assert.equal(persistedResult.raw, 2);
assert.equal(persistedResult.normalised, 12);
assert.equal(persistedResult.normalizationVersion, normalizationVersion);
assert.equal(persistedResult.revision, revision.revision);
const merit = await fetch(`${api}/api/merit`, { headers: scenarioHeaders(token) });
assert.ok(merit.ok);
const meritPayload = await merit.json() as { results: Array<{ applicantId: string; rank: number }> };
assert.ok(meritPayload.results.some(result => result.applicantId === applicantId && result.rank > 0));
const readModel = await post("/api/results/read-model/rebuild", {});
assert.equal(readModel.revision, revision.revision);
const notification = await post("/api/notifications/sms", {
  candidateId: applicantId, type: "persistence-test", revision: revision.revision, drop: true
});
assert.equal(notification.channel, "whatsapp");
assert.equal(notification.attempts, 2);
const notificationRetry = await post("/api/notifications/sms", {
  candidateId: applicantId, type: "persistence-test", revision: revision.revision
});
assert.equal(notificationRetry.duplicate, true);
const departmentFirstAttempt = await post("/api/departments/notify", {
  endpoint: "persistence-department", revision: revision.revision, down: true
});
const departmentRetry = await post("/api/departments/notify", {
  endpoint: "persistence-department", revision: revision.revision
});
assert.equal(departmentFirstAttempt.signature, departmentRetry.signature);
assert.equal(departmentRetry.delivered, true);
assert.equal(departmentRetry.attempts, 2);
assert.equal(queryDatabase(
  `SELECT count(*) FROM notification_attempts a
   JOIN notification_requests n USING (idempotency_key)
   WHERE n.applicant_id = '${applicantId}'`
), "2");
assert.equal(queryDatabase(
  `SELECT attempts::text FROM department_deliveries
   WHERE endpoint = 'persistence-department' AND revision = ${revision.revision}`
), "2");
assert.equal(queryDatabase(`SELECT count(*) FROM sheets WHERE id = '${sheetId}'`), "1");
assert.equal(queryDatabase(`SELECT count(*) FROM marks WHERE applicant_id = '${applicantId}' AND sheet_id = '${sheetId}'`), "1");

composeRestartApi();
const deadline = Date.now() + 30000;
let payment: Record<string, unknown> | undefined;
while (Date.now() < deadline) {
  try {
    const response = await fetch(`${api}/api/payments/${applicantId}`, {
      headers: scenarioHeaders(token)
    });
    if (response.ok) {
      payment = await response.json() as Record<string, unknown>;
      break;
    }
  } catch (error) {
    if (!(error instanceof TypeError)) throw error;
  }
  await new Promise(resolve => setTimeout(resolve, 250));
}
assert.equal(payment?.status, "paid", "payment was not available after the API restart");
assert.equal(persistedSeat(), seatBeforeRestart, "seat allocation did not persist across API restart");
assert.equal(queryDatabase(`SELECT status FROM scan_batches WHERE id = '${scanBatchId}'`), "completed");
assert.equal(queryDatabase(
  `SELECT status FROM attendance_records WHERE applicant_id = '${applicantId}' AND shift = ${shift}`
), "present");
assert.equal(queryDatabase(
  `SELECT status FROM notification_requests
   WHERE applicant_id = '${applicantId}' AND notification_type = 'persistence-test'`
), "delivered");
assert.equal(queryDatabase(`SELECT count(*) FROM centres WHERE id = '${centreId}'`), "0");
const resultAfterRestart = await fetch(`${api}/api/results/${applicantId}`, {
  headers: scenarioHeaders(token)
});
assert.ok(resultAfterRestart.ok, "published result was not available after API restart");
assert.deepEqual(
  await resultAfterRestart.json(),
  persistedResult,
  "sheet, marks, or publication state did not persist across API restart"
);
let status = "0|0|0";
while (Date.now() < deadline && status !== "2|2|2") {
  status = outboxStatus();
  if (status !== "2|2|2") await new Promise(resolve => setTimeout(resolve, 250));
}
assert.equal(status, "2|2|2", "outbox events were not published and consumed exactly once");
const handlerDeadline = Date.now() + 30000;
while (Date.now() < handlerDeadline && resultHandlerCount(Number(revision.revision)) === "0") {
  await new Promise(resolve => setTimeout(resolve, 250));
}
assert.ok(Number(resultHandlerCount(Number(revision.revision))) > 0,
  "result revision event did not invoke the versioned read-model handler");
const redeliveryId = enqueueDuplicate(outboxEventIds()[0]);
let redelivery: Record<string, unknown> | undefined;
const redeliveryDeadline = Date.now() + 30000;
while (Date.now() < redeliveryDeadline) {
  try {
    const response = await fetch(`${api}/api/jobs/domain-events/${redeliveryId}`, {
      headers: scenarioHeaders(token)
    });
    if (response.ok) {
      const job = await response.json() as { state: string; result?: Record<string, unknown> };
      if (job.state === "completed") {
        redelivery = job.result;
        break;
      }
      if (job.state === "failed") throw new Error("duplicate event job failed");
    }
  } catch (error) {
    if (!(error instanceof TypeError)) throw error;
  }
  await new Promise(resolve => setTimeout(resolve, 250));
}
assert.equal(redelivery?.duplicate, true, "inbox did not deduplicate redelivered event");
assert.equal(outboxStatus(), "2|2|2", "duplicate delivery created another inbox receipt");

console.log("postgres persistence: outbox events reached inbox; API restart and duplicate event delivery were handled");
