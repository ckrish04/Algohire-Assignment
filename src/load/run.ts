import request from "supertest";
import { createApp } from "../app.js";
import { Store } from "../store.js";

const store = new Store();
store.seedDemo();
store.published = true;
store.revision = 1;
store.marks.set("CAND-0001", {
  raw: 4, normalised: 50, wrong: 0, keyVersion: 1, normalizationVersion: 1, sheetId: "S-1"
});
store.snapshotResults(store.revision);
const app = createApp(store);
const started = performance.now();
const count = Number(process.argv[2] || 1000);
const concurrency = Number(process.argv[3] || 100);
if (!Number.isInteger(count) || count < 1 || !Number.isInteger(concurrency) || concurrency < 1) {
  throw new Error("request count and concurrency must be positive integers");
}
for (let offset = 0; offset < count; offset += concurrency) {
  const batchSize = Math.min(concurrency, count - offset);
  const responses = await Promise.all(
    Array.from({ length: batchSize }, () => request(app).get("/api/results/CAND-0001"))
  );
  if (responses.some(response => response.status !== 200)) {
    throw new Error("load test requests did not all return the current published result");
  }
}
const elapsed = performance.now() - started;
console.log(JSON.stringify({
  requests: count,
  concurrency,
  elapsedMs: Math.round(elapsed),
  requestsPerSecond: Math.round(count * 1000 / elapsed)
}));
