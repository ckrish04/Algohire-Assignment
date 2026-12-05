import test from "node:test";
import assert from "node:assert/strict";
import request from "supertest";
import { createApp } from "../app.js";
import { Store } from "../store.js";
import { scoreAnswers } from "../scoring.js";
import { generateAdmitCardPdf } from "../admit-card-pdf.js";
import { resolveDomainEventHandler } from "../domain-events.js";
import { createHmac } from "node:crypto";
import { parsePrintedAnswers, isSupportedImage } from "../ocr.js";
import {
  createRazorpayOrder,
  sendDepartmentWebhook,
  sendTwilioMessage,
  verifyRazorpayPaymentSignature
} from "../integrations.js";

function liveStore() {
  const store = new Store();
  store.seedDemo();
  return store;
}

test("domain event dispatch rejects unknown types and versions", () => {
  assert.equal(resolveDomainEventHandler("result.published", 1), "result-read-model");
  assert.equal(resolveDomainEventHandler("payment.confirmed", 1), "aggregate-committed");
  assert.throws(() => resolveDomainEventHandler("result.published", 2), /unsupported .* event version/);
  assert.throws(() => resolveDomainEventHandler("unregistered.event", 1), /unsupported domain event type/);
});

test("payment success callbacks are exactly-once", async () => {
  const store = liveStore();
  const app = createApp(store);
  const first = await request(app).post("/api/payments/CAND-0001/callback").send({ gatewayId: "gw-1" });
  const second = await request(app).post("/api/payments/CAND-0001/callback").send({ gatewayId: "gw-1" });
  assert.equal(first.status, 200);
  assert.equal(second.body.idempotent, true);
  assert.equal(store.applicants.get("CAND-0001")?.paid, true);
});

test("candidate applications require and persist an E.164 phone number", async () => {
  const store = liveStore();
  const app = createApp(store);
  const invalid = await request(app).post("/api/applications").send({
    name: "New Candidate", phone: "555-0100", districtPreferences: ["North"]
  });
  const valid = await request(app).post("/api/applications").send({
    name: "New Candidate", phone: "+14155550100", districtPreferences: ["North"]
  });
  assert.equal(invalid.status, 400);
  assert.equal(valid.status, 201);
  assert.equal(store.applicants.get(valid.body.id)?.phone, "+14155550100");
});

test("Razorpay signatures verify the exact order/payment pair and webhook bytes", async () => {
  const previous = {
    keyId: process.env.RAZORPAY_KEY_ID,
    keySecret: process.env.RAZORPAY_KEY_SECRET,
    webhookSecret: process.env.RAZORPAY_WEBHOOK_SECRET
  };
  const previousFetch = globalThis.fetch;
  process.env.RAZORPAY_KEY_ID = "test-key";
  process.env.RAZORPAY_KEY_SECRET = "test-secret";
  process.env.RAZORPAY_WEBHOOK_SECRET = "test-webhook-secret";
  globalThis.fetch = async () => new Response(JSON.stringify({
    id: "payment-1", order_id: "order-1", amount: 10_000, currency: "INR", status: "captured"
  }), { status: 200 });
  try {
    const store = liveStore();
    const payment = store.payments.get("CAND-0001")!;
    payment.status = "pending";
    payment.razorpayOrderId = "order-1";
    payment.amountPaise = 10_000;
    const app = createApp(store);
    const paymentSignature = createHmac("sha256", "test-secret")
      .update("order-1|payment-1").digest("hex");
    const verified = await request(app).post("/api/payments/CAND-0001/verify").send({
      razorpay_order_id: "order-1",
      razorpay_payment_id: "payment-1",
      razorpay_signature: paymentSignature
    });
    assert.equal(verified.status, 200);
    assert.equal(store.applicants.get("CAND-0001")?.paid, true);
    assert.equal(verifyRazorpayPaymentSignature("order-1", "payment-1", paymentSignature, "test-secret"), true);
    assert.equal(verifyRazorpayPaymentSignature("order-other", "payment-1", paymentSignature, "test-secret"), false);

    payment.status = "pending";
    payment.gatewayId = undefined;
    store.applicants.get("CAND-0001")!.paid = false;
    globalThis.fetch = async () => new Response(JSON.stringify({
      id: "payment-1", order_id: "order-1", amount: 10_000, currency: "INR", status: "authorized"
    }), { status: 200 });
    const authorized = await request(app).post("/api/payments/CAND-0001/verify").send({
      razorpay_order_id: "order-1",
      razorpay_payment_id: "payment-1",
      razorpay_signature: paymentSignature
    });
    assert.equal(authorized.status, 202);
    assert.equal(store.applicants.get("CAND-0001")?.paid, false);
    const webhookBody = JSON.stringify({
      event: "payment.captured",
      payload: { payment: { entity: {
        order_id: "order-1", id: "payment-2", amount: 10_000, currency: "INR"
      } } }
    });
    const webhookSignature = createHmac("sha256", "test-webhook-secret").update(webhookBody).digest("hex");
    const webhook = await request(app).post("/api/webhooks/razorpay")
      .set("content-type", "application/json")
      .set("x-razorpay-signature", webhookSignature)
      .send(webhookBody);
    assert.equal(webhook.status, 200);
    assert.equal(store.applicants.get("CAND-0001")?.paid, true);
    const rejected = await request(app).post("/api/webhooks/razorpay")
      .set("content-type", "application/json")
      .set("x-razorpay-signature", "00")
      .send(webhookBody);
    assert.equal(rejected.status, 401);
  } finally {
    if (previous.keyId === undefined) delete process.env.RAZORPAY_KEY_ID;
    else process.env.RAZORPAY_KEY_ID = previous.keyId;
    if (previous.keySecret === undefined) delete process.env.RAZORPAY_KEY_SECRET;
    else process.env.RAZORPAY_KEY_SECRET = previous.keySecret;
    if (previous.webhookSecret === undefined) delete process.env.RAZORPAY_WEBHOOK_SECRET;
    else process.env.RAZORPAY_WEBHOOK_SECRET = previous.webhookSecret;
    globalThis.fetch = previousFetch;
  }
});

test("Razorpay order creation uses the server-configured INR amount", async () => {
  const previousFetch = globalThis.fetch;
  let requestBody = "";
  globalThis.fetch = async (_input, init = {}) => {
    requestBody = String(init.body);
    return new Response(JSON.stringify({ id: "order-test", amount: 10_000, currency: "INR" }), { status: 200 });
  };
  try {
    const order = await createRazorpayOrder(
      { keyId: "test-key", keySecret: "test-secret" },
      "CAND-TEST",
      10_000
    );
    assert.deepEqual(order, { orderId: "order-test", amountPaise: 10_000 });
    const body = JSON.parse(requestBody) as {
      amount: number;
      currency: string;
      receipt: string;
      notes: { applicantId: string };
    };
    assert.equal(body.amount, 10_000);
    assert.equal(body.currency, "INR");
    assert.match(body.receipt, /^app-[a-f0-9]{32}$/);
    assert.deepEqual(body.notes, { applicantId: "CAND-TEST" });
  } finally {
    globalThis.fetch = previousFetch;
  }
});

test("printed OCR answer parsing maps answer labels and flags missing or ambiguous answers", () => {
  const complete = parsePrintedAnswers("Q1: A 2-B 3=C", 3);
  assert.deepEqual(complete.answers, [1, 2, 3]);
  assert.equal(complete.complete, true);
  assert.equal(complete.ambiguous, false);
  assert.deepEqual(parsePrintedAnswers("1:A2:B 3:.C", 3).answers, [1, 2, 3]);

  const uncertain = parsePrintedAnswers("1:A 2:B 2:D", 3);
  assert.deepEqual(uncertain.answers, [1, 2, -1]);
  assert.equal(uncertain.complete, false);
  assert.equal(uncertain.ambiguous, true);
  assert.equal(isSupportedImage(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), "image/png"), true);
});

test("Twilio and department requests use configured destinations and signed payloads", async () => {
  const previousFetch = globalThis.fetch;
  const requests: Array<{ url: string; init: RequestInit }> = [];
  globalThis.fetch = async (input, init = {}) => {
    requests.push({ url: String(input), init });
    return new Response(JSON.stringify({ sid: "SM-test" }), { status: 201 });
  };
  try {
    const twilio = await sendTwilioMessage("+14155550100", "sms", {
      TWILIO_ACCOUNT_SID: "AC-test",
      TWILIO_AUTH_TOKEN: "token-test",
      TWILIO_SMS_FROM: "+14155550101"
    });
    assert.equal(twilio.delivered, true);
    assert.equal(requests[0].url, "https://api.twilio.com/2010-04-01/Accounts/AC-test/Messages.json");
    const smsBody = new URLSearchParams(String(requests[0].init.body));
    assert.equal(smsBody.get("To"), "+14155550100");
    assert.equal(smsBody.get("From"), "+14155550101");

    const payload = { revision: 3, results: [] };
    const sent = await sendDepartmentWebhook("https://department.example/results", payload, "signed-value");
    assert.equal(sent, true);
    assert.equal(requests[1].url, "https://department.example/results");
    assert.equal(new Headers(requests[1].init.headers).get("x-parikshahub-signature"), "sha256=signed-value");
    assert.equal(requests[1].init.body, JSON.stringify(payload));
  } finally {
    globalThis.fetch = previousFetch;
  }
});

test("objection filing is idempotent and an upheld objection refunds only once", async () => {
  const store = liveStore();
  const app = createApp(store);
  const [first, duplicate] = await Promise.all([
    request(app).post("/api/objections").send({ applicantId: "CAND-0001", question: 7 }),
    request(app).post("/api/objections").send({ applicantId: "CAND-0001", question: 7 })
  ]);
  assert.equal(first.status, 201);
  assert.equal(duplicate.status, 200);
  assert.equal(first.body.id, duplicate.body.id);
  assert.equal(duplicate.body.duplicate, true);

  const [decision, repeatedDecision] = await Promise.all([
    request(app).post(`/api/objections/${first.body.id}/decide`).send({ status: "upheld" }),
    request(app).post(`/api/objections/${first.body.id}/decide`).send({ status: "upheld" })
  ]);
  assert.equal(decision.status, 200);
  assert.equal(decision.body.refunded, true);
  assert.equal(decision.body.refundId, repeatedDecision.body.refundId);
  assert.equal([decision, repeatedDecision].filter(result => result.body.idempotent === false).length, 1);
  assert.equal(store.bus.events.filter(event => event.type === "objection.refunded").length, 1);
});

test("objections require registration payment and valid input", async () => {
  const app = createApp(liveStore());
  const unpaid = await request(app).post("/api/objections").send({ applicantId: "CAND-0011", question: 1 });
  const invalid = await request(app).post("/api/objections").send({ applicantId: "CAND-0001", question: 0 });
  assert.equal(unpaid.status, 409);
  assert.equal(invalid.status, 400);
});

test("notification delivery falls back to WhatsApp and deduplicates successful retries", async () => {
  const app = createApp(liveStore());
  const first = await request(app).post("/api/notifications/sms").send({
    candidateId: "CAND-0001", type: "result", revision: 1, drop: true
  });
  assert.equal(first.body.delivered, true);
  assert.equal(first.body.channel, "whatsapp");
  assert.equal(first.body.attempts, 2);
  const retry = await request(app).post("/api/notifications/sms").send({
    candidateId: "CAND-0001", type: "result", revision: 1
  });
  assert.equal(retry.body.duplicate, true);
  assert.equal(retry.body.attempts, 2);
});

test("department delivery signs a stable revision and retries until acknowledged", async () => {
  const store = liveStore();
  store.published = true;
  store.revision = 1;
  store.marks.set("CAND-0001", {
    raw: 3, normalised: 3, wrong: 0, keyVersion: 1, normalizationVersion: 1, sheetId: "S-1"
  });
  store.snapshotResults(1);
  const app = createApp(store);
  const failed = await request(app).post("/api/departments/notify").send({
    endpoint: "department-simulator", revision: 1, down: true
  });
  assert.equal(failed.body.delivered, false);
  assert.equal(failed.body.attempts, 1);
  const retry = await request(app).post("/api/departments/notify").send({
    endpoint: "department-simulator", revision: 1
  });
  assert.equal(retry.body.delivered, true);
  assert.equal(retry.body.attempts, 2);
  assert.equal(retry.body.signature, failed.body.signature);
  const duplicate = await request(app).post("/api/departments/notify").send({
    endpoint: "department-simulator", revision: 1
  });
  assert.equal(duplicate.body.duplicate, true);
  assert.equal(duplicate.body.attempts, 2);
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

test("centre and answer-key setup rejects invalid operational configuration", async () => {
  const app = createApp(liveStore());
  const invalidCentre = await request(app).post("/api/centres").send({
    id: "CTR-INVALID", district: "North", seats: 4, groundFloorSeats: 5, scribeSeats: 0
  });
  const invalidKey = await request(app).post("/api/answer-keys").send({
    shift: 4, version: 1, answers: [[1], []]
  });
  const validKey = await request(app).post("/api/answer-keys").send({
    shift: 1, version: 1, answers: [[1, 2], null]
  });
  assert.equal(invalidCentre.status, 400);
  assert.equal(invalidKey.status, 400);
  assert.equal(validKey.status, 201);
});

test("sheet upload deduplicates and score/revision traces", async () => {
  const store = liveStore();
  const app = createApp(store);
  await request(app).post("/api/answer-keys").send({ shift: 1, version: 1, answers: [[1, 2], [3], [2], [4]] });
  const normalization = await request(app).post("/api/normalization-versions").send({
    version: 2,
    parameters: [1, 2, 3].map(shift => ({
      shift, shiftMean: 0, shiftStandardDeviation: 2, overallMean: 10, overallStandardDeviation: 4
    }))
  });
  assert.equal(normalization.status, 201);
  await request(app).post("/api/sheets/upload").send({ sheetId: "S-1", uploadKey: "U-1", applicantId: "CAND-0001", shift: 1, answers: [1, 3, 2, 4] });
  const duplicate = await request(app).post("/api/sheets/upload").send({ sheetId: "S-ignored", uploadKey: "U-1", applicantId: "CAND-0001", shift: 1, answers: [1, 3, 2, 4] });
  assert.equal(duplicate.body.duplicate, true);
  await request(app).post("/api/score");
  const early = await request(app).post("/api/results/publish");
  assert.equal(early.status, 425);
  await request(app).post("/api/results/schedule").send({ publishMinute: "2020-01-01T00:00:00.000Z" });
  await request(app).post("/api/results/publish");
  const result = await request(app).get("/api/results/CAND-0001");
  assert.equal(result.status, 200);
  assert.equal(result.body.keyVersion, 1);
  assert.equal(result.body.normalizationVersion, 2);
  assert.equal(result.body.normalised, 18);
  assert.equal(result.body.rank, 1);
  assert.equal(result.body.sheetId, "S-1");
  const merit = await request(app).get("/api/merit");
  assert.equal(merit.body.results[0].applicantId, "CAND-0001");
  const rebuilt = await request(app).post("/api/results/read-model/rebuild");
  assert.equal(rebuilt.body.rebuilt, 1);
  await request(app).post("/api/answer-keys").send({
    shift: 1, version: 2, answers: [[2], [3], [2], [4]]
  });
  await request(app).post("/api/score");
  const revision = await request(app).post("/api/results/revise").send({ reason: "answer key correction" });
  assert.equal(revision.body.revision, 2);
  const revisedResult = await request(app).get("/api/results/CAND-0001");
  assert.equal(revisedResult.body.revision, 2);
  assert.equal(revisedResult.body.keyVersion, 2);
  assert.equal(store.resultSnapshots.get(1)?.get("CAND-0001")?.keyVersion, 1);
});

test("scan batches resume after retries without reprocessing accepted sheets", async () => {
  const store = liveStore();
  const app = createApp(store);
  const firstItem = {
    sheetId: "BATCH-S-1", uploadKey: "BATCH-U-1", applicantId: "CAND-0001", shift: 1, answers: [1, 2]
  };
  const firstAttempt = await request(app).post("/api/scans/batches").send({
    batchId: "BATCH-RESUME-1", totalItems: 2, sheets: [firstItem]
  });
  assert.equal(firstAttempt.status, 202);
  assert.equal(firstAttempt.body.batch.processedItems, 1);
  const conflictingRetry = await request(app).post("/api/scans/batches").send({
    batchId: "BATCH-RESUME-1",
    totalItems: 2,
    sheets: [{ ...firstItem, applicantId: "CAND-0002" }]
  });
  assert.equal(conflictingRetry.status, 409);
  const retry = await request(app).post("/api/scans/batches").send({
    batchId: "BATCH-RESUME-1", totalItems: 2, sheets: [firstItem]
  });
  assert.equal(retry.status, 202);
  assert.equal(retry.body.batch.processedItems, 1);
  assert.equal(retry.body.items[0].duplicate, true);

  const second = await request(app).post("/api/scans/batches").send({
    batchId: "BATCH-RESUME-1",
    totalItems: 2,
    sheets: [{ sheetId: "BATCH-S-2", uploadKey: "BATCH-U-2", applicantId: "CAND-0002", shift: 1, answers: [2, 1] }]
  });
  assert.equal(second.status, 200);
  assert.equal(second.body.batch.status, "completed");
  assert.equal(second.body.batch.processedItems, 2);
  assert.equal(store.sheets.size, 2);
});

test("manual review queue exposes questionable scans and resolution updates the sheet", async () => {
  const app = createApp(liveStore());
  const upload = await request(app).post("/api/sheets/upload").send({
    sheetId: "REVIEW-1", uploadKey: "REVIEW-UPLOAD-1", applicantId: "CAND-0001",
    shift: 1, answers: [], manualReview: true
  });
  assert.equal(upload.body.status, "manual-review");
  const queue = await request(app).get("/api/sheets/review-queue?shift=1");
  assert.equal(queue.body.sheets.length, 1);
  const reviewed = await request(app).post("/api/sheets/REVIEW-1/review").send({ answers: [1, 2] });
  assert.equal(reviewed.body.status, "pending");
  const emptyQueue = await request(app).get("/api/sheets/review-queue");
  assert.equal(emptyQueue.body.sheets.length, 0);
});

test("attendance reconciliation keeps absent candidates out of scoring", async () => {
  const store = new Store();
  store.applicants.set("PRESENT", {
    id: "PRESENT", name: "Present Candidate", districtPreferences: ["North"],
    applicationTime: "2026-01-01T00:00:00.000Z", dateOfBirth: "2000-01-01", paid: true
  });
  store.applicants.set("ABSENT", {
    id: "ABSENT", name: "Absent Candidate", districtPreferences: ["North"],
    applicationTime: "2026-01-02T00:00:00.000Z", dateOfBirth: "2000-01-01", paid: true
  });
  store.centres.set("NORTH-1", {
    id: "NORTH-1", district: "North", seats: 2, groundFloorSeats: 2, scribeSeats: 2
  });
  store.seats.set("PRESENT", { applicantId: "PRESENT", centreId: "NORTH-1", shift: 1, version: 1, valid: true });
  store.seats.set("ABSENT", { applicantId: "ABSENT", centreId: "NORTH-1", shift: 1, version: 1, valid: true });
  const app = createApp(store);
  await request(app).post("/api/answer-keys").send({ shift: 1, version: 1, answers: [[1], [2]] });
  await request(app).post("/api/sheets/upload").send({
    sheetId: "PRESENT-SHEET", applicantId: "PRESENT", shift: 1, answers: [1, 2]
  });
  await request(app).post("/api/sheets/upload").send({
    sheetId: "ABSENT-SHEET", applicantId: "ABSENT", shift: 1, answers: [1, 2]
  });
  const reconciliation = await request(app).post("/api/attendance/reconcile").send({
    shift: 1, presentApplicantIds: ["PRESENT"]
  });
  assert.equal(reconciliation.body.absent, 1);
  const lateUpload = await request(app).post("/api/sheets/upload").send({
    sheetId: "ABSENT-LATE-SHEET", applicantId: "ABSENT", shift: 1, answers: [1, 2]
  });
  assert.equal(lateUpload.body.status, "absent");
  const scoring = await request(app).post("/api/score");
  assert.equal(scoring.body.scored, 1);
  assert.equal(store.marks.has("PRESENT"), true);
  assert.equal(store.marks.has("ABSENT"), false);
  assert.equal(store.sheets.get("ABSENT-SHEET")?.status, "absent");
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

test("admit-card generation produces a valid PDF", async () => {
  const pdf = await generateAdmitCardPdf({
    applicantId: "CAND-TEST",
    candidateName: "Test Candidate",
    centreId: "CTR-1",
    shift: 2,
    version: 3,
    verificationUrl: "http://localhost:3000/api/admit-cards/verify/123e4567-e89b-12d3-a456-426614174000"
  });
  assert.equal(pdf.subarray(0, 4).toString(), "%PDF");
  assert.ok(pdf.subarray(-32).toString().includes("%%EOF"));
  assert.ok(pdf.length > 1000);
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

test("centre cancellation uses another shift when the preferred centre is full", async () => {
  const store = new Store();
  store.applicants.set("A", {
    id: "A", name: "A", districtPreferences: ["North"], applicationTime: "2026-01-01T00:00:00.000Z",
    dateOfBirth: "2000-01-01", paid: true
  });
  store.applicants.set("B", {
    id: "B", name: "B", districtPreferences: ["South"], applicationTime: "2026-01-02T00:00:00.000Z",
    dateOfBirth: "2000-01-01", paid: true
  });
  store.centres.set("NORTH-1", {
    id: "NORTH-1", district: "North", seats: 1, groundFloorSeats: 0, scribeSeats: 0
  });
  store.centres.set("SOUTH-1", {
    id: "SOUTH-1", district: "South", seats: 1, groundFloorSeats: 0, scribeSeats: 0
  });
  const app = createApp(store);

  await request(app).post("/api/allocate");
  assert.equal(store.seats.get("A")?.centreId, "NORTH-1");
  assert.equal(store.seats.get("B")?.centreId, "SOUTH-1");
  await request(app).post("/api/centres/NORTH-1/cancel");

  assert.equal(store.seats.get("A")?.centreId, "SOUTH-1");
  assert.equal(store.seats.get("A")?.shift, 2);
  assert.equal(store.seats.get("B")?.shift, 1);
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
