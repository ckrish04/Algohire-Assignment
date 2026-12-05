import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { v4 as uuid } from "uuid";

const api = process.env.API_URL || "http://localhost:3000";
const applicantId = `PERSIST-${uuid()}`;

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
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body)
  });
  assert.ok(response.ok, `${path} returned ${response.status}`);
  return response.json() as Promise<Record<string, unknown>>;
}

const created = await post("/api/applications", {
  id: applicantId,
  name: "PostgreSQL persistence scenario",
  districtPreferences: ["North"]
});
assert.equal(created.id, applicantId);

const paymentResults = await Promise.all([
  post(`/api/payments/${applicantId}/callback`, { gatewayId: `GW-${applicantId}` }),
  post(`/api/payments/${applicantId}/callback`, { gatewayId: `GW-${applicantId}` })
]);
assert.deepEqual(paymentResults.map(result => result.idempotent).sort(), [false, true]);

composeRestartApi();
const deadline = Date.now() + 30000;
let payment: Record<string, unknown> | undefined;
while (Date.now() < deadline) {
  try {
    const response = await fetch(`${api}/api/payments/${applicantId}`);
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
let status = "0|0|0";
while (Date.now() < deadline && status !== "2|2|2") {
  status = outboxStatus();
  if (status !== "2|2|2") await new Promise(resolve => setTimeout(resolve, 250));
}
assert.equal(status, "2|2|2", "outbox events were not published and consumed exactly once");
const redeliveryId = enqueueDuplicate(outboxEventIds()[0]);
let redelivery: Record<string, unknown> | undefined;
const redeliveryDeadline = Date.now() + 30000;
while (Date.now() < redeliveryDeadline) {
  try {
    const response = await fetch(`${api}/api/jobs/domain-events/${redeliveryId}`);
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
