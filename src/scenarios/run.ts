import assert from "node:assert/strict";
import request from "supertest";
import { createApp } from "../app.js";
import { Store } from "../store.js";

const scenario = process.argv[2] || "all";
const store = new Store();
store.seedDemo();
const app = createApp(store);

async function scenario1() {
  const first = await request(app).post("/api/payments/CAND-0011/callback").send({ gatewayId: "GW-1" });
  const retry = await request(app).post("/api/payments/CAND-0011/callback").send({ gatewayId: "GW-1" });
  const paymentEvents = store.bus.events.filter(event =>
    event.type === "payment.confirmed" && event.payload.applicantId === "CAND-0011");
  assert.equal(first.status, 200);
  assert.equal(first.body.idempotent, false);
  assert.equal(retry.body.idempotent, true);
  assert.equal(store.applicants.get("CAND-0011")?.paid, true);
  assert.equal(paymentEvents.length, 1);
  console.log("scenario 1: payment callback retry produced exactly one confirmation");
}

async function scenario2() {
  const first = await request(app).post("/api/allocate");
  const snapshot = first.body.seats.map((s: any) => `${s.applicantId}:${s.centreId}:${s.shift}`).sort();
  const second = await request(app).post("/api/allocate");
  const rerun = second.body.seats.map((s: any) => `${s.applicantId}:${s.centreId}:${s.shift}`).sort();
  assert.deepEqual(rerun, snapshot);
  assert.equal(new Set(second.body.seats.map((s: any) => s.applicantId)).size, second.body.seats.length);
  for (const centre of store.centres.values()) {
    for (let shift = 1; shift <= 3; shift++) {
      const allocated = second.body.seats.filter((s: any) => s.centreId === centre.id && s.shift === shift);
      assert.ok(allocated.length <= centre.seats);
      assert.ok(allocated.filter((s: any) => {
        const accessibility = store.applicants.get(s.applicantId)?.accessibility;
        return accessibility === "ground-floor" || accessibility === "both";
      }).length <= centre.groundFloorSeats);
      assert.ok(allocated.filter((s: any) => {
        const accessibility = store.applicants.get(s.applicantId)?.accessibility;
        return accessibility === "scribe" || accessibility === "both";
      }).length <= centre.scribeSeats);
    }
  }
  console.log("scenario 2: repeatable allocation preserves capacity and accessibility");
}

async function scenario4() {
  const applicants = [...store.applicants.values()];
  for (const applicant of applicants.slice(0, Math.ceil(applicants.length / 2))) {
    await request(app).post(`/api/admit-cards/${applicant.id}/generate`);
  }
  const versionsBeforeRestart = new Map([...store.admitCards].map(([id, card]) => [id, card.version]));
  for (const applicant of applicants) await request(app).post(`/api/admit-cards/${applicant.id}/generate`);
  assert.equal(store.admitCards.size, applicants.length);
  for (const applicant of applicants) {
    assert.equal(store.admitCards.get(applicant.id)?.status, "ready");
    if (versionsBeforeRestart.has(applicant.id)) {
      assert.equal(store.admitCards.get(applicant.id)?.version, versionsBeforeRestart.get(applicant.id));
    }
  }
  console.log("scenario 4: retry after simulated worker restart leaves one current card per applicant");
}

async function scenario7() {
  const upload = { sheetId: "S-1", uploadKey: "BATCH-1:SHEET-1", applicantId: "CAND-0001", shift: 1, answers: [1] };
  await request(app).post("/api/sheets/upload").send(upload);
  const retry = await request(app).post("/api/sheets/upload").send({ ...upload, sheetId: "S-1-copy" });
  assert.equal(retry.body.duplicate, true);
  assert.equal([...store.sheets.values()].filter(s => s.uploadKey === upload.uploadKey).length, 1);
  console.log("scenario 7: repeated upload key maps to one sheet");
}

async function scenario10() {
  await request(app).post("/api/answer-keys").send({ shift: 1, version: 1, answers: [[1], [2], [3], [4]] });
  await request(app).post("/api/sheets/upload").send({ sheetId: "S-10", uploadKey: "U-10", applicantId: "CAND-0001", shift: 1, answers: [1, 4, 3, 3] });
  await request(app).post("/api/score");
  const initialMark = store.marks.get("CAND-0001");
  await request(app).post("/api/results/publish").send({ minute: "2099-12-31T10:00:00.000Z" });
  await request(app).post("/api/answer-keys").send({ shift: 1, version: 2, answers: [[2], [2, 4], null, [3, 4]] });
  await request(app).post("/api/score");
  const revisedMark = store.marks.get("CAND-0001");
  const revision = await request(app).post("/api/results/revise").send({ reason: "Three answer changes and one dropped question" });
  assert.equal(initialMark?.keyVersion, 1);
  assert.equal(revisedMark?.keyVersion, 2);
  assert.notEqual(revisedMark?.raw, initialMark?.raw);
  assert.equal(revision.body.revision, 2);
  console.log("scenario 10: new key version re-scores the sheet and publishes an explained revision");
}

const scenarios: Record<string, () => Promise<void>> = { "1": scenario1, "2": scenario2, "4": scenario4, "7": scenario7, "10": scenario10 };
if (scenario === "all") {
  for (const fn of Object.values(scenarios)) await fn();
} else {
  if (!scenarios[scenario]) throw new Error(`Unknown scenario ${scenario}`);
  await scenarios[scenario]();
}
