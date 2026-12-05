import request from "supertest";
import { createApp } from "../app.js";
import { Store } from "../store.js";

const store = new Store();
store.seedDemo();
store.published = true;
store.marks.set("CAND-0001", { raw: 4, normalised: 50, wrong: 0, keyVersion: 1, sheetId: "S-1" });
const app = createApp(store);
const started = performance.now();
const count = Number(process.argv[2] || 1000);
await Promise.all(Array.from({ length: count }, () => request(app).get("/api/results/CAND-0001")));
const elapsed = performance.now() - started;
console.log(JSON.stringify({ requests: count, elapsedMs: Math.round(elapsed), requestsPerSecond: Math.round(count * 1000 / elapsed) }));
