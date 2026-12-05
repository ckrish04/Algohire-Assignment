import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { getControllerToken, scenarioHeaders } from "./live-api.js";

const api = process.env.API_URL || "http://localhost:3000";
const token = getControllerToken();
const batchId = `CRASH-BATCH-${randomUUID()}`;
const sheetPrefix = `${batchId}-SHEET-`;
const totalItems = 500;

function compose(...args: string[]) {
  const result = spawnSync("docker", ["compose", ...args], { stdio: "inherit" });
  if (result.error) throw result.error;
  assert.equal(result.status, 0, `docker compose ${args.join(" ")} failed`);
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
  throw new Error("API did not recover after the process kill");
}

const sheets = Array.from({ length: totalItems }, (_, index) => ({
  sheetId: `${sheetPrefix}${index}`,
  uploadKey: `${batchId}-UPLOAD-${index}`,
  applicantId: "CAND-0001",
  shift: 1,
  answers: [index % 4, (index + 1) % 4, (index + 2) % 4, (index + 3) % 4]
}));

async function submitBatch() {
  return fetch(`${api}/api/scans/batches`, {
    method: "POST",
    headers: scenarioHeaders(token),
    body: JSON.stringify({ batchId, totalItems, sheets })
  });
}

const inFlight = submitBatch().then(
  response => ({ response }),
  error => ({ error })
);
const deadline = Date.now() + 60000;
let progress = 0;
while (Date.now() < deadline) {
  progress = Number(queryDatabase(
    `SELECT processed_items FROM scan_batches WHERE id = '${batchId}'`
  ) || 0);
  if (progress >= 10 && progress < totalItems) break;
  const outcome = await Promise.race([
    inFlight,
    new Promise<undefined>(resolve => setTimeout(() => resolve(undefined), 50))
  ]);
  if (outcome) {
    if ("error" in outcome) throw new Error(`scan batch request failed: ${String(outcome.error)}`);
    assert.ok(outcome.response.status < 500, `scan batch completed before fault injection: ${outcome.response.status}`);
    throw new Error("scan batch completed before a mid-run process kill could be injected");
  }
}
assert.ok(progress >= 10 && progress < totalItems, `batch did not reach a partial state; progress=${progress}`);

compose("kill", "-s", "SIGKILL", "api");
await inFlight;
const persistedBeforeRetry = Number(queryDatabase(
  `SELECT processed_items FROM scan_batches WHERE id = '${batchId}'`
));
assert.ok(persistedBeforeRetry > 0 && persistedBeforeRetry < totalItems);

compose("up", "--force-recreate", "-d", "api");
await waitForApi();
const retry = await submitBatch();
assert.equal(retry.status, 200, `batch retry returned ${retry.status}`);
const resumed = await retry.json() as {
  batch: { status: string; totalItems: number; processedItems: number };
  items: Array<{ duplicate: boolean }>;
};
assert.equal(resumed.batch.status, "completed");
assert.equal(resumed.batch.totalItems, totalItems);
assert.equal(resumed.batch.processedItems, totalItems);
assert.equal(resumed.items.filter(item => item.duplicate).length, persistedBeforeRetry);

queryDatabase(
  `DELETE FROM scan_batch_items WHERE batch_id = '${batchId}';
   DELETE FROM sheets WHERE id LIKE '${sheetPrefix}%';
   DELETE FROM scan_batches WHERE id = '${batchId}';`
);
compose("restart", "api");
await waitForApi();
console.log(`scan crash recovery: SIGKILL after ${persistedBeforeRetry}/${totalItems} items; retry completed without duplicates`);
