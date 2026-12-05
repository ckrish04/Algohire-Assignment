import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";

const api = process.env.API_URL || "http://localhost:3000";

function compose(action: "stop" | "start") {
  const result = spawnSync("docker", ["compose", action, "admit-worker"], { stdio: "inherit" });
  if (result.error) throw result.error;
  assert.equal(result.status, 0, `docker compose ${action} admit-worker failed`);
}

async function post(path: string, body: unknown) {
  const response = await fetch(`${api}${path}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body)
  });
  assert.equal(response.status, path === "/api/applications" ? 201 : 202);
  return response.json();
}

async function getJob(queue: string, jobId: string) {
  const response = await fetch(`${api}/api/jobs/${queue}/${encodeURIComponent(jobId)}`);
  assert.equal(response.status, 200);
  return response.json() as Promise<{ state: string; result?: { artifactKey: string } }>;
}

compose("stop");
try {
  const applicant = await post("/api/applications", {
    name: "Worker restart demo",
    districtPreferences: ["North"]
  }) as { id: string };
  const job = await post("/api/jobs/admit-cards", { applicantId: applicant.id }) as { queue: string; jobId: string };
  const stoppedState = await getJob(job.queue, job.jobId);
  assert.equal(stoppedState.state, "waiting");

  compose("start");
  const deadline = Date.now() + 30000;
  let completed = await getJob(job.queue, job.jobId);
  while (completed.state !== "completed" && Date.now() < deadline) {
    await new Promise(resolve => setTimeout(resolve, 200));
    completed = await getJob(job.queue, job.jobId);
  }
  assert.equal(completed.state, "completed");
  assert.equal(completed.result?.artifactKey, `admit-cards/${applicant.id}/v1.pdf`);
  console.log("worker restart: queued job completed after all admit workers restarted");
} finally {
  compose("start");
}
