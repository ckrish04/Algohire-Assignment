import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { getControllerToken, scenarioHeaders } from "./live-api.js";

const api = process.env.API_URL || "http://localhost:3000";
const token = getControllerToken();

function compose(...args: string[]) {
  const result = spawnSync("docker", ["compose", ...args], { stdio: "inherit" });
  if (result.error) throw result.error;
  assert.equal(result.status, 0, `docker compose ${args.join(" ")} failed`);
}

async function post(path: string, body: unknown) {
  const response = await fetch(`${api}${path}`, {
    method: "POST",
    headers: scenarioHeaders(token),
    body: JSON.stringify(body)
  });
  const expectedStatus = path === "/api/applications" ? 201
    : path.includes("/api/payments/") || path === "/api/allocate" ? 200
      : 202;
  assert.equal(response.status, expectedStatus, `${path} returned ${response.status}`);
  return response.json();
}

async function getJob(queue: string, jobId: string) {
  const response = await fetch(`${api}/api/jobs/${queue}/${encodeURIComponent(jobId)}`, {
    headers: scenarioHeaders(token)
  });
  if (response.status === 404) return undefined;
  assert.equal(response.status, 200);
  return response.json() as Promise<{ state: string; result?: { artifactKey: string } }>;
}

compose("stop", "admit-worker");
try {
  const applicant = await post("/api/applications", {
    name: "Worker restart demo",
    phone: "+14155550123",
    districtPreferences: ["North"]
  }) as { id: string };
  await post(`/api/payments/${applicant.id}/callback`, { gatewayId: `GW-${applicant.id}` });
  await post("/api/allocate", {});
  const job = await post("/api/jobs/admit-cards", { applicantId: applicant.id }) as { queue: string; jobId: string };
  const stoppedDeadline = Date.now() + 30000;
  let stoppedState: Awaited<ReturnType<typeof getJob>>;
  do {
    stoppedState = await getJob(job.queue, job.jobId);
    if (stoppedState?.state === "waiting") break;
    await new Promise(resolve => setTimeout(resolve, 200));
  } while (Date.now() < stoppedDeadline);
  assert.ok(
    stoppedState?.state === "waiting" || stoppedState?.state === "prioritized",
    `expected queued job while worker was stopped; received ${stoppedState?.state}`
  );

  process.env.ADMIT_CARD_TEST_DELAY_MS = "60000";
  compose("up", "--force-recreate", "-d", "admit-worker");
  const activeDeadline = Date.now() + 30000;
  let active: Awaited<ReturnType<typeof getJob>>;
  do {
    active = await getJob(job.queue, job.jobId);
    if (active?.state === "active") break;
    await new Promise(resolve => setTimeout(resolve, 200));
  } while (Date.now() < activeDeadline);
  assert.equal(active?.state, "active", "admit-card job never became active before the worker crash");

  compose("kill", "-s", "SIGKILL", "admit-worker");
  process.env.ADMIT_CARD_TEST_DELAY_MS = "0";
  compose("up", "--force-recreate", "-d", "admit-worker");
  const deadline = Date.now() + 120000;
  let completed: Awaited<ReturnType<typeof getJob>>;
  do {
    completed = await getJob(job.queue, job.jobId);
    if (completed?.state === "completed") break;
    await new Promise(resolve => setTimeout(resolve, 200));
  } while (Date.now() < deadline);
  assert.equal(completed?.state, "completed");
  assert.match(completed.result?.artifactKey || "", /^admit-cards\/[a-f0-9]+\/v1\.pdf$/);
  console.log("worker crash: active PDF job recovered after SIGKILL and completed on retry");
} finally {
  process.env.ADMIT_CARD_TEST_DELAY_MS = "0";
  compose("up", "--force-recreate", "-d", "admit-worker");
}
