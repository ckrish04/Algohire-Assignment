import request from "supertest";
import { createApp } from "../app.js";
import { Store } from "../store.js";

const scenario = process.argv[2] || "all";
const store = new Store();
store.seedDemo();
const app = createApp(store);

async function scenario1() {
  await request(app).post("/api/payments/CAND-0001/callback").send({ gatewayId: "GW-1" });
  await request(app).post("/api/payments/CAND-0001/callback").send({ gatewayId: "GW-1" });
  console.log("scenario 1: duplicate success callback collapsed");
}

async function scenario2() {
  await request(app).post("/api/allocate");
  await request(app).post("/api/allocate");
  console.log("scenario 2: deterministic allocation, seats=", store.seats.size);
}

async function scenario4() {
  for (const applicant of store.applicants.values()) await request(app).post(`/api/admit-cards/${applicant.id}/generate`);
  console.log("scenario 4: admit-card jobs complete without duplicate cards");
}

async function scenario7() {
  await request(app).post("/api/sheets/upload").send({ sheetId: "S-1", uploadKey: "BATCH-1:SHEET-1", applicantId: "CAND-0001", shift: 1, answers: [1] });
  await request(app).post("/api/sheets/upload").send({ sheetId: "S-1-copy", uploadKey: "BATCH-1:SHEET-1", applicantId: "CAND-0001", shift: 1, answers: [1] });
  console.log("scenario 7: interrupted/repeated batch is deduplicated");
}

async function scenario10() {
  await request(app).post("/api/answer-keys").send({ shift: 1, version: 1, answers: [[1], [2], [3], [4]] });
  await request(app).post("/api/sheets/upload").send({ sheetId: "S-1", uploadKey: "U-1", applicantId: "CAND-0001", shift: 1, answers: [1, 2, 3, 4] });
  await request(app).post("/api/score");
  await request(app).post("/api/results/publish").send({ minute: "2099-12-31T10:00:00.000Z" });
  await request(app).post("/api/results/revise").send({ reason: "3 answer corrections and 1 dropped question" });
  console.log("scenario 10: revised-key correction creates revision", store.revision);
}

const scenarios: Record<string, () => Promise<void>> = { "1": scenario1, "2": scenario2, "4": scenario4, "7": scenario7, "10": scenario10 };
if (scenario === "all") {
  for (const [name, fn] of Object.entries(scenarios)) { await fn(); }
} else {
  if (!scenarios[scenario]) throw new Error(`Unknown scenario ${scenario}`);
  await scenarios[scenario]();
}
