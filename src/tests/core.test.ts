import test from "node:test";
import assert from "node:assert/strict";
import request from "supertest";
import { createApp } from "../app.js";
import { Store } from "../store.js";
import { scoreAnswers } from "../scoring.js";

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
    for (let shift = 1; shift <= 3; shift++) {
      const assigned = [...store.seats.values()].filter(s => s.centreId === centre.id && s.shift === shift);
      assert.ok(assigned.length <= centre.seats);
      assert.ok(assigned.filter(s => {
        const accessibility = store.applicants.get(s.applicantId)?.accessibility;
        return accessibility === "ground-floor" || accessibility === "both";
      }).length <= centre.groundFloorSeats);
      assert.ok(assigned.filter(s => {
        const accessibility = store.applicants.get(s.applicantId)?.accessibility;
        return accessibility === "scribe" || accessibility === "both";
      }).length <= centre.scribeSeats);
    }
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

test("scoring handles dropped and multi-answer questions with versioned normalisation", () => {
  const result = scoreAnswers([1, 4, 3, 3], {
    answers: [[2], [2, 4], null, [3, 4]],
    keyVersion: 2,
    normalizationVersion: 3,
    shiftMean: 1,
    shiftStandardDeviation: 2,
    overallMean: 10,
    overallStandardDeviation: 4
  });
  assert.deepEqual(result, {
    raw: 2.75,
    normalised: 13.5,
    wrong: 1,
    keyVersion: 2,
    normalizationVersion: 3
  });
  assert.equal(scoreAnswers([], {
    answers: [[2]],
    keyVersion: 1,
    normalizationVersion: 1,
    shiftMean: 0,
    shiftStandardDeviation: 1,
    overallMean: 0,
    overallStandardDeviation: 1
  }).wrong, 0);
  assert.throws(() => scoreAnswers([], {
    answers: [],
    keyVersion: 1,
    normalizationVersion: 1,
    shiftMean: 0,
    shiftStandardDeviation: 0,
    overallMean: 0,
    overallStandardDeviation: 1
  }), /standard deviation/);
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

test("seeded randomized allocation datasets preserve capacity and accessibility", async () => {
  for (let seed = 1; seed <= 100; seed++) {
    const store = liveStore();
    const app = createApp(store);
    let randomState = seed;
    const random = () => {
      randomState = (randomState * 48271) % 2147483647;
      return randomState / 2147483647;
    };
    for (const centre of store.centres.values()) {
      centre.seats = 1 + Math.floor(random() * 5);
      centre.groundFloorSeats = Math.floor(random() * (centre.seats + 1));
      centre.scribeSeats = Math.floor(random() * (centre.seats + 1));
    }
    for (const applicant of store.applicants.values()) {
      const districts = ["North", "South", "Central"];
      applicant.districtPreferences = districts.sort(() => random() - 0.5);
      const needs = [undefined, "ground-floor", "scribe", "both"] as const;
      applicant.accessibility = needs[Math.floor(random() * needs.length)];
      applicant.applicationTime = new Date(Date.UTC(2026, 0, 1, 0, Math.floor(random() * 60), Math.floor(random() * 60))).toISOString();
    }
    const firstRun = await request(app).post("/api/allocate");
    const secondRun = await request(app).post("/api/allocate");
    assert.deepEqual(
      secondRun.body.seats.map((s: any) => `${s.applicantId}:${s.centreId}:${s.shift}`).sort(),
      firstRun.body.seats.map((s: any) => `${s.applicantId}:${s.centreId}:${s.shift}`).sort()
    );
    const allocated = new Set(store.seats.keys());
    assert.equal(allocated.size, store.seats.size);
    for (const centre of store.centres.values()) {
      for (let shift = 1; shift <= 3; shift++) {
        const assigned = [...store.seats.values()].filter(s => s.centreId === centre.id && s.shift === shift);
        assert.ok(assigned.length <= centre.seats);
        assert.ok(assigned.filter(s => {
          const accessibility = store.applicants.get(s.applicantId)?.accessibility;
          return accessibility === "ground-floor" || accessibility === "both";
        }).length <= centre.groundFloorSeats);
        assert.ok(assigned.filter(s => {
          const accessibility = store.applicants.get(s.applicantId)?.accessibility;
          return accessibility === "scribe" || accessibility === "both";
        }).length <= centre.scribeSeats);
      }
    }
  }
});
