import test from "node:test";
import assert from "node:assert/strict";
import request from "supertest";
import { createApp } from "../app.js";
import { Store } from "../store.js";

function liveStore() {
  const store = new Store();
  store.seedDemo();
  return store;
}

test("payment success callbacks are exactly-once", async () => {
  const store = liveStore();
  const app = createApp(store);
  const first = await request(app).post("/api/payments/CAND-0001/callback").send({ gatewayId: "gw-1" });
  const second = await request(app).post("/api/payments/CAND-0001/callback").send({ gatewayId: "gw-1" });
  assert.equal(first.status, 200);
  assert.equal(second.body.idempotent, true);
  assert.equal(store.applicants.get("CAND-0001")?.paid, true);
});

test("allocation is deterministic and has no overfill", async () => {
  const store = liveStore();
  const app = createApp(store);
  await request(app).post("/api/allocate");
  const first = [...store.seats.values()].map(s => `${s.applicantId}:${s.centreId}:${s.shift}`).sort();
  await request(app).post("/api/allocate");
  const second = [...store.seats.values()].map(s => `${s.applicantId}:${s.centreId}:${s.shift}`).sort();
  assert.deepEqual(first, second);
  for (const centre of store.centres.values()) {
    const count = [...store.seats.values()].filter(s => s.centreId === centre.id).length;
    assert.ok(count <= centre.seats);
  }
});

test("sheet upload deduplicates and score/revision traces", async () => {
  const store = liveStore();
  const app = createApp(store);
  await request(app).post("/api/answer-keys").send({ shift: 1, version: 1, answers: [[1, 2], [3], [2], [4]] });
  await request(app).post("/api/sheets/upload").send({ sheetId: "S-1", uploadKey: "U-1", applicantId: "CAND-0001", shift: 1, answers: [1, 3, 2, 4] });
  const duplicate = await request(app).post("/api/sheets/upload").send({ sheetId: "S-ignored", uploadKey: "U-1", applicantId: "CAND-0001", shift: 1, answers: [1, 3, 2, 4] });
  assert.equal(duplicate.body.duplicate, true);
  await request(app).post("/api/score");
  await request(app).post("/api/results/publish").send({ minute: "2099-12-31T10:00:00.000Z" });
  const result = await request(app).get("/api/results/CAND-0001");
  assert.equal(result.status, 200);
  assert.equal(result.body.keyVersion, 1);
  assert.equal(result.body.sheetId, "S-1");
});

test("centre cancellation reissues only moved seats", async () => {
  const store = liveStore();
  const app = createApp(store);
  await request(app).post("/api/allocate");
  const before = new Map([...store.seats.entries()].map(([id, s]) => [id, s.centreId]));
  await request(app).post("/api/centres/CTR-N-1/cancel");
  for (const [id, oldCentre] of before) {
    const newSeat = store.seats.get(id);
    if (oldCentre !== "CTR-N-1") assert.equal(newSeat?.centreId, oldCentre);
  }
});

test("random allocation invariant sequence", async () => {
  for (let seed = 1; seed <= 100; seed++) {
    const store = liveStore();
    const app = createApp(store);
    for (const applicant of store.applicants.values()) {
      applicant.applicationTime = new Date(Date.UTC(2026, 0, 1, 0, seed % 60, seed % 17)).toISOString();
    }
    await request(app).post("/api/allocate");
    const allocated = new Set(store.seats.keys());
    assert.equal(allocated.size, store.seats.size);
    for (const seat of store.seats.values()) assert.ok(store.centres.has(seat.centreId));
  }
});
