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

async function scenario3() {
  const before = new Map([...store.seats.entries()].map(([id, seat]) => [id, seat.centreId]));
  const cancellation = await request(app).post("/api/centres/CTR-N-1/cancel");
  assert.equal(cancellation.status, 200);
  assert.ok(cancellation.body.moved > 0);
  for (const [applicantId, centreId] of before) {
    if (centreId !== "CTR-N-1") assert.equal(store.seats.get(applicantId)?.centreId, centreId);
  }
  assert.equal(store.centres.has("CTR-N-1"), false);
  console.log("scenario 3: centre cancellation moves affected candidates without disturbing other seats");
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

async function scenario5() {
  const applicantId = "CAND-0001";
  const previous = store.admitCards.get(applicantId);
  const update = await request(app).post("/api/admit-cards/photograph").send({
    applicantId, photoUrl: "data:image/png;base64,cHJvdG8="
  });
  assert.equal(update.status, 200);
  assert.equal(update.body.version, (previous?.version || 0) + 1);
  assert.equal(previous?.status, "invalid");
  console.log("scenario 5: photo replacement invalidates the old card and requests an urgent version");
}

async function scenario7() {
  const upload = { sheetId: "S-1", uploadKey: "BATCH-1:SHEET-1", applicantId: "CAND-0001", shift: 1, answers: [1] };
  await request(app).post("/api/sheets/upload").send(upload);
  const retry = await request(app).post("/api/sheets/upload").send({ ...upload, sheetId: "S-1-copy" });
  assert.equal(retry.body.duplicate, true);
  assert.equal([...store.sheets.values()].filter(s => s.uploadKey === upload.uploadKey).length, 1);
  console.log("scenario 7: repeated upload key maps to one sheet");
}

async function scenario9() {
  const first = await request(app).post("/api/objections").send({ applicantId: "CAND-0001", question: 3 });
  const retry = await request(app).post("/api/objections").send({ applicantId: "CAND-0001", question: 3 });
  assert.equal(first.status, 201);
  assert.equal(retry.body.id, first.body.id);
  assert.equal(retry.body.duplicate, true);
  const decision = await request(app).post(`/api/objections/${first.body.id}/decide`).send({ status: "upheld" });
  const repeated = await request(app).post(`/api/objections/${first.body.id}/decide`).send({ status: "upheld" });
  assert.equal(decision.body.refunded, true);
  assert.equal(repeated.body.refundId, decision.body.refundId);
  console.log("scenario 9: duplicate objections charge once and an upheld decision refunds once");
}

async function scenario10() {
  await request(app).post("/api/answer-keys").send({ shift: 1, version: 1, answers: [[1], [2], [3], [4]] });
  await request(app).post("/api/sheets/upload").send({ sheetId: "S-10", uploadKey: "U-10", applicantId: "CAND-0001", shift: 1, answers: [1, 4, 3, 3] });
  await request(app).post("/api/score");
  const initialMark = store.marks.get("CAND-0001");
  await request(app).post("/api/results/schedule").send({ publishMinute: "2020-01-01T00:00:00.000Z" });
  await request(app).post("/api/results/publish");
  await request(app).post("/api/answer-keys").send({ shift: 1, version: 2, answers: [[2], [2, 4], null, [3, 4]] });
  await request(app).post("/api/score");
  const revisedMark = store.marks.get("CAND-0001");
  const revision = await request(app).post("/api/results/revise").send({ reason: "Three answer changes and one dropped question" });
  const publishedResult = await request(app).get("/api/results/CAND-0001");
  assert.equal(initialMark?.keyVersion, 1);
  assert.equal(revisedMark?.keyVersion, 2);
  assert.notEqual(revisedMark?.raw, initialMark?.raw);
  assert.equal(revision.body.revision, 2);
  assert.equal(publishedResult.body.keyVersion, 2);
  assert.equal(store.resultSnapshots.get(1)?.get("CAND-0001")?.keyVersion, 1);
  console.log("scenario 10: new key version re-scores the sheet and publishes an explained revision");
}

async function scenario11() {
  const batchId = "SCENARIO-11-BATCH";
  const first = await request(app).post("/api/scans/batches").send({
    batchId,
    totalItems: 2,
    sheets: [{ sheetId: "SCENARIO-11-A", uploadKey: "SCENARIO-11-UPLOAD-A", applicantId: "CAND-0002", shift: 2, answers: [1] }]
  });
  assert.equal(first.status, 202);
  const replay = await request(app).post("/api/scans/batches").send({
    batchId,
    totalItems: 2,
    sheets: [{ sheetId: "IGNORED-11", uploadKey: "SCENARIO-11-UPLOAD-A", applicantId: "CAND-0002", shift: 2, answers: [2] }]
  });
  assert.equal(replay.body.batch.processedItems, 1);
  const resumed = await request(app).post("/api/scans/batches").send({
    batchId,
    totalItems: 2,
    sheets: [{ sheetId: "SCENARIO-11-B", uploadKey: "SCENARIO-11-UPLOAD-B", applicantId: "CAND-0003", shift: 2, answers: [2] }]
  });
  assert.equal(resumed.body.batch.status, "completed");
  assert.equal(resumed.body.batch.processedItems, 2);
  console.log("scenario 11: partially accepted scan batch resumes without duplicate items");
}

async function scenario13() {
  const notification = await request(app).post("/api/notifications/sms").send({
    candidateId: "CAND-0001", type: "scenario-13", revision: store.revision, drop: true
  });
  assert.equal(notification.body.delivered, true);
  assert.equal(notification.body.channel, "whatsapp");
  const retry = await request(app).post("/api/notifications/sms").send({
    candidateId: "CAND-0001", type: "scenario-13", revision: store.revision
  });
  assert.equal(retry.body.duplicate, true);
  const failed = await request(app).post("/api/departments/notify").send({
    endpoint: "scenario-department", revision: store.revision, down: true
  });
  const delivered = await request(app).post("/api/departments/notify").send({
    endpoint: "scenario-department", revision: store.revision
  });
  assert.equal(delivered.body.delivered, true);
  assert.equal(delivered.body.signature, failed.body.signature);
  console.log("scenario 13: SMS fallback and signed department retry are idempotent");
}

async function scenario15() {
  const assigned = store.seats.get("CAND-0001");
  assert.ok(assigned?.valid);
  const others = [...store.seats.values()]
    .filter(seat => seat.valid && seat.shift === assigned.shift && seat.applicantId !== "CAND-0001");
  const result = await request(app).post("/api/attendance/reconcile").send({
    shift: assigned.shift,
    presentApplicantIds: ["CAND-0001"]
  });
  assert.equal(result.status, 200);
  assert.equal(result.body.absent, others.length);
  assert.equal(store.attendance.get(`CAND-0001:${assigned.shift}`), "present");
  assert.ok(others.every(seat => store.attendance.get(`${seat.applicantId}:${assigned.shift}`) === "absent"));
  console.log("scenario 15: reconciliation records present and absent candidates per shift");
}

async function scenario16() {
  const shift = store.seats.get("CAND-0001")?.shift === 1 ? 2 : 1;
  const upload = await request(app).post("/api/sheets/upload").send({
    sheetId: "SCENARIO-16-CORRUPT", uploadKey: "SCENARIO-16-UPLOAD",
    applicantId: "CAND-0004", shift, answers: [], corrupt: true
  });
  assert.equal(upload.body.status, "corrupt");
  const queue = await request(app).get(`/api/sheets/review-queue?shift=${shift}`);
  assert.ok(queue.body.sheets.some((sheet: { id: string }) => sheet.id === "SCENARIO-16-CORRUPT"));
  const reviewed = await request(app).post("/api/sheets/SCENARIO-16-CORRUPT/review").send({ answers: [1, 2, 3] });
  assert.equal(reviewed.body.status, "pending");
  console.log("scenario 16: corrupt scan is quarantined and can be manually corrected");
}

async function scenario18() {
  const merit = await request(app).get("/api/merit");
  assert.equal(merit.status, 200);
  assert.equal(merit.body.revision, store.revision);
  const rebuild = await request(app).post("/api/results/read-model/rebuild");
  assert.equal(rebuild.status, 200);
  assert.equal(rebuild.body.rebuilt, merit.body.results.length);
  assert.ok(merit.body.results.every((result: { rank: number }, index: number) => result.rank === index + 1));
  console.log("scenario 18: merit ranks are deterministic and the result read model rebuilds");
}

const scenarios: Record<string, () => Promise<void>> = {
  "1": scenario1,
  "2": scenario2,
  "3": scenario3,
  "4": scenario4,
  "5": scenario5,
  "7": scenario7,
  "9": scenario9,
  "10": scenario10,
  "11": scenario11,
  "13": scenario13,
  "15": scenario15,
  "16": scenario16,
  "18": scenario18
};
if (scenario === "all") {
  for (const fn of Object.values(scenarios)) await fn();
} else {
  if (!scenarios[scenario]) throw new Error(`Unknown scenario ${scenario}`);
  await scenarios[scenario]();
}
