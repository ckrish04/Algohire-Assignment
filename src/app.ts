import express from "express";
import cors from "cors";
import { Store } from "./store.js";
import { v4 as uuid } from "uuid";
import type { AnswerKey, Sheet } from "./types.js";
import { hashJobIdPart, JobQueues, QUEUE_NAMES, scoringJobId, type QueueName, type ScoringJob } from "./jobs.js";
import { scoreAnswers } from "./scoring.js";
import type { PostgresRepository } from "./database.js";

export function createApp(store = new Store(), jobs?: JobQueues, database?: PostgresRepository) {
  const app = express();
  app.use(cors());
  app.use(express.json({ limit: "4mb" }));
  app.get("/api/health", (_req, res) => res.json({ ok: true, revision: store.revision }));

  app.post("/api/jobs/admit-cards", async (req, res) => {
    if (!jobs) return res.status(503).json({ error: "job queue is unavailable" });
    const applicantId = String(req.body.applicantId || "");
    const applicant = store.applicants.get(applicantId);
    if (!applicant) return res.status(404).json({ error: "applicant not found" });
    const version = (store.admitCards.get(applicantId)?.version || 0) + 1;
    const job = await jobs.enqueue(
      QUEUE_NAMES.admitCards,
      "generate-admit-card",
      { applicantId, candidateName: applicant.name, version },
      `admit-${hashJobIdPart(applicantId)}-v${version}`
    );
    res.status(202).json(job);
  });

  app.post("/api/jobs/scoring", async (req, res) => {
    if (!jobs) return res.status(503).json({ error: "job queue is unavailable" });
    const data = req.body as Partial<ScoringJob>;
    if (
      typeof data.sheetId !== "string" || !data.sheetId ||
      !Array.isArray(data.answers) || !data.answers.every(Number.isInteger) ||
      !Array.isArray(data.key) ||
      !data.key.every(answer => answer === null || (Array.isArray(answer) && answer.every(Number.isInteger))) ||
      !Number.isInteger(data.keyVersion) || !Number.isInteger(data.normalizationVersion) ||
      typeof data.shiftMean !== "number" || !Number.isFinite(data.shiftMean) ||
      typeof data.shiftStandardDeviation !== "number" || !Number.isFinite(data.shiftStandardDeviation) ||
      data.shiftStandardDeviation <= 0 ||
      typeof data.overallMean !== "number" || !Number.isFinite(data.overallMean) ||
      typeof data.overallStandardDeviation !== "number" || !Number.isFinite(data.overallStandardDeviation)
    ) {
      return res.status(400).json({ error: "invalid scoring payload or normalization parameters" });
    }
    const scoringData = data as ScoringJob;
    const job = await jobs.enqueue(
      QUEUE_NAMES.scoring,
      "score-sheet",
      scoringData,
      scoringJobId(scoringData)
    );
    res.status(202).json(job);
  });

  app.get("/api/jobs/:queue/:jobId", async (req, res) => {
    if (!jobs) return res.status(503).json({ error: "job queue is unavailable" });
    const queueName = req.params.queue;
    if (
      queueName !== QUEUE_NAMES.admitCards &&
      queueName !== QUEUE_NAMES.scoring &&
      queueName !== QUEUE_NAMES.domainEvents
    ) {
      return res.status(400).json({ error: "unknown queue" });
    }
    const job = await jobs.get(queueName as QueueName, req.params.jobId);
    if (!job) return res.status(404).json({ error: "job not found" });
    res.json(job);
  });

  app.post("/api/auth/login", (req, res) => {
    const role = String(req.body.role || "candidate");
    res.json({ token: `demo-${role}-token`, role });
  });

  app.post("/api/applications", async (req, res) => {
    const id = String(req.body.id || `CAND-${uuid().slice(0, 8).toUpperCase()}`);
    const applicant = {
      id, name: String(req.body.name || "Candidate"),
      photoUrl: req.body.photoUrl,
      districtPreferences: Array.isArray(req.body.districtPreferences) ? req.body.districtPreferences : ["North"],
      accessibility: req.body.accessibility,
      applicationTime: String(req.body.applicationTime || store.clock().toISOString()),
      dateOfBirth: String(req.body.dateOfBirth || "2000-01-01"), paid: false
    };
    if (database) await database.createApplicant(applicant);
    store.applicants.set(id, applicant);
    store.payments.set(id, { applicantId: id, status: "pending" });
    store.bus.publish("application.created", { applicantId: id });
    res.status(201).json(applicant);
  });

  app.post("/api/payments/:applicantId/callback", async (req, res) => {
    const { applicantId } = req.params;
    if (database) {
      const gatewayId = String(req.body.gatewayId || `GW-${uuid()}`);
      const payment = await database.confirmPayment(applicantId, gatewayId);
      if (!payment) return res.status(404).json({ error: "applicant not found" });
      if (payment.idempotent) {
        const applicant = store.applicants.get(applicantId);
        if (applicant) applicant.paid = true;
        store.payments.set(applicantId, { applicantId, status: "paid" });
        return res.json({ applicantId, status: "paid", idempotent: true });
      }
      const applicant = store.applicants.get(applicantId);
      if (applicant) applicant.paid = true;
      store.payments.set(applicantId, { applicantId, status: "paid", gatewayId });
      store.bus.publish("payment.confirmed", { applicantId, gatewayId });
      return res.json({ applicantId, status: "paid", idempotent: false });
    }
    const existing = store.payments.get(applicantId);
    if (!existing) return res.status(404).json({ error: "applicant not found" });
    if (existing.status === "paid") return res.json({ applicantId, status: "paid", idempotent: true });
    existing.status = "paid";
    existing.gatewayId = String(req.body.gatewayId || `GW-${uuid()}`);
    const applicant = store.applicants.get(applicantId);
    if (applicant) applicant.paid = true;
    store.bus.publish("payment.confirmed", { applicantId, gatewayId: existing.gatewayId });
    res.json({ applicantId, status: "paid", idempotent: false });
  });

  app.get("/api/payments/:applicantId", async (req, res) => {
    const payment = database
      ? await database.getPayment(req.params.applicantId)
      : store.payments.get(req.params.applicantId);
    res.json(payment || { error: "not found" });
  });

  app.post("/api/centres", (req, res) => {
    const c = req.body as any;
    const centre = { id: String(c.id), district: String(c.district), seats: Number(c.seats), groundFloorSeats: Number(c.groundFloorSeats || 0), scribeSeats: Number(c.scribeSeats || 0) };
    store.centres.set(centre.id, centre);
    res.status(201).json(centre);
  });

  app.post("/api/allocate", (_req, res) => {
    store.seats.clear();
    const occupied = new Map<string, { total: number; groundFloor: number; scribe: number }>();
    const sorted = [...store.applicants.values()].sort((a, b) =>
      a.applicationTime.localeCompare(b.applicationTime) || a.id.localeCompare(b.id));
    for (const applicant of sorted) {
      if (!applicant.paid) continue;
      let allocation: { centreId: string; shift: number } | undefined;
      for (const district of applicant.districtPreferences) {
        const candidates = [...store.centres.values()]
          .filter(c => c.district === district)
          .sort((a, b) => a.id.localeCompare(b.id));
        for (const centre of candidates) {
          const shifts = [1, 2, 3].sort((a, b) =>
            (occupied.get(`${centre.id}:${a}`)?.total || 0) -
            (occupied.get(`${centre.id}:${b}`)?.total || 0) || a - b);
          for (const shift of shifts) {
            const key = `${centre.id}:${shift}`;
            const count = occupied.get(key) || { total: 0, groundFloor: 0, scribe: 0 };
            const needsGroundFloor = applicant.accessibility === "ground-floor" || applicant.accessibility === "both";
            const needsScribe = applicant.accessibility === "scribe" || applicant.accessibility === "both";
            if (count.total >= centre.seats) continue;
            if (needsGroundFloor && count.groundFloor >= centre.groundFloorSeats) continue;
            if (needsScribe && count.scribe >= centre.scribeSeats) continue;
            allocation = { centreId: centre.id, shift };
            occupied.set(key, {
              total: count.total + 1,
              groundFloor: count.groundFloor + Number(needsGroundFloor),
              scribe: count.scribe + Number(needsScribe)
            });
            break;
          }
          if (allocation) break;
        }
        if (allocation) break;
      }
      if (allocation) {
        store.seats.set(applicant.id, {
          applicantId: applicant.id, centreId: allocation.centreId, shift: allocation.shift, version: 1, valid: true
        });
      }
    }
    store.bus.publish("allocation.completed", { candidateCount: store.seats.size });
    res.json({ allocated: store.seats.size, seats: [...store.seats.values()] });
  });

  app.post("/api/centres/:centreId/cancel", (req, res) => {
    const centreId = req.params.centreId;
    const moved = [...store.seats.values()].filter(s => s.centreId === centreId && s.valid);
    const alternatives = [...store.centres.values()].filter(c => c.id !== centreId).sort((a, b) => a.id.localeCompare(b.id));
    for (const seat of moved) {
      seat.valid = false;
      store.seats.delete(seat.applicantId);
      const applicant = store.applicants.get(seat.applicantId);
      let target: typeof alternatives[number] | undefined;
      if (applicant) {
        for (const district of applicant.districtPreferences) {
          target = alternatives.find(c => c.district === district);
          if (target) break;
        }
      }
      target ||= alternatives[0];
      if (target) {
        store.seats.set(seat.applicantId, { applicantId: seat.applicantId, centreId: target.id, shift: seat.shift, version: seat.version + 1, valid: true });
      }
    }
    store.centres.delete(centreId);
    store.bus.publish("admit-card.invalidated", { centreId, moved: moved.length });
    res.json({ moved: moved.length });
  });

  app.get("/api/admit-cards/:applicantId", (req, res) => {
    const id = req.params.applicantId;
    const card = store.admitCards.get(id);
    if (!card) {
      store.admitCards.set(id, { applicantId: id, version: 1, status: "generating" });
      return res.status(202).json({ status: "generating", position: store.admissionCounter++ });
    }
    res.json(card);
  });

  app.post("/api/admit-cards/:applicantId/generate", (req, res) => {
    const id = req.params.applicantId;
    const previous = store.admitCards.get(id);
    if (previous?.status === "ready") return res.json(previous);
    if (previous) previous.status = "invalid";
    const card = { applicantId: id, version: (previous?.version || 0) + 1, status: "ready" as const, pdfUrl: `/files/admit-${id}-v${(previous?.version || 0) + 1}.pdf` };
    store.admitCards.set(id, card);
    res.json(card);
  });

  app.post("/api/admit-cards/photograph", (req, res) => {
    const applicant = store.applicants.get(String(req.body.applicantId));
    if (!applicant) return res.status(404).json({ error: "applicant not found" });
    applicant.photoUrl = String(req.body.photoUrl);
    const old = store.admitCards.get(applicant.id);
    if (old) old.status = "invalid";
    const card = { applicantId: applicant.id, version: (old?.version || 0) + 1, status: "ready" as const, pdfUrl: `/files/admit-${applicant.id}-v${(old?.version || 0) + 1}.pdf` };
    store.admitCards.set(applicant.id, card);
    store.bus.publish("admit-card.invalidated", { applicantId: applicant.id, reason: "photo-updated" });
    res.json(card);
  });

  app.post("/api/sheets/upload", (req, res) => {
    const sheetId = String(req.body.sheetId);
    const uploadKey = String(req.body.uploadKey || sheetId);
    const existing = [...store.sheets.values()].find(s => s.uploadKey === uploadKey);
    if (existing) return res.json({ sheetId: existing.id, duplicate: true, status: existing.status });
    const sheet: Sheet = {
      id: sheetId, applicantId: String(req.body.applicantId),
      shift: Number(req.body.shift || 1), answers: Array.isArray(req.body.answers) ? req.body.answers : [],
      status: req.body.corrupt ? "corrupt" : "pending", uploadKey,
      imageUrl: req.body.imageUrl
    };
    store.sheets.set(sheetId, sheet);
    store.bus.publish("sheet.uploaded", { sheetId, uploadKey });
    res.status(201).json({ sheetId, duplicate: false, status: sheet.status });
  });

  app.post("/api/sheets/:sheetId/review", (req, res) => {
    const sheet = store.sheets.get(req.params.sheetId);
    if (!sheet) return res.status(404).json({ error: "sheet not found" });
    sheet.answers = req.body.answers;
    sheet.status = "pending";
    res.json(sheet);
  });

  app.post("/api/answer-keys", (req, res) => {
    const answers = req.body.answers as (number[] | null)[];
    const key: AnswerKey = { id: uuid(), version: Number(req.body.version || 1), shift: Number(req.body.shift || 1), answers };
    store.keys.set(`${key.shift}:${key.version}`, key);
    res.status(201).json(key);
  });

  app.post("/api/objections", (req, res) => {
    const id = uuid();
    store.objections.set(id, { applicantId: String(req.body.applicantId), question: Number(req.body.question), paid: true, status: "pending", refunded: false });
    res.status(201).json({ id, fee: 100, status: "pending" });
  });

  app.post("/api/objections/:id/decide", (req, res) => {
    const objection = store.objections.get(req.params.id);
    if (!objection) return res.status(404).json({ error: "objection not found" });
    if (req.body.status === "upheld" && !objection.refunded) {
      objection.status = "upheld";
      objection.refunded = true;
      store.bus.publish("objection.refunded", { objectionId: req.params.id, amount: 100 });
    } else if (!objection.refunded) {
      objection.status = "rejected";
    }
    res.json(objection);
  });

  app.post("/api/score", (_req, res) => {
    const revisedKeys = [...store.keys.values()].sort((a, b) => b.version - a.version);
    let scored = 0;
    for (const sheet of store.sheets.values()) {
      if (sheet.status === "corrupt" || sheet.status === "manual-review" || sheet.status === "absent") continue;
      const key = revisedKeys.find(k => k.shift === sheet.shift);
      if (!key) continue;
      const score = scoreAnswers(sheet.answers, {
        answers: key.answers,
        keyVersion: key.version,
        normalizationVersion: 1,
        shiftMean: 0,
        shiftStandardDeviation: 1,
        overallMean: 0,
        overallStandardDeviation: 1
      });
      store.marks.set(sheet.applicantId, { ...score, sheetId: sheet.id });
      sheet.status = "scored";
      scored++;
    }
    res.json({ scored });
  });

  app.post("/api/results/publish", (req, res) => {
    const minute = req.body.minute || store.publishMinute;
    store.publishMinute = minute;
    const everySheet = [...store.sheets.values()].every(s => s.status === "scored" || s.status === "corrupt" || s.status === "absent");
    if (!everySheet) return res.status(409).json({ error: "not every readable sheet is scored" });
    store.published = true;
    store.revision++;
    store.bus.publish("result.published", { revision: store.revision, minute });
    res.json({ published: true, revision: store.revision, minute });
  });

  app.post("/api/results/revise", (req, res) => {
    store.revision++;
    store.published = true;
    const reason = String(req.body.reason || "Correction");
    store.bus.publish("result.revised", { revision: store.revision, reason });
    res.json({ revision: store.revision, reason });
  });

  app.get("/api/results/:applicantId", (req, res) => {
    if (!store.published) return res.status(404).json({ error: "result not yet published" });
    const mark = store.marks.get(req.params.applicantId);
    if (!mark) return res.status(404).json({ error: "mark not found" });
    res.json({ applicantId: req.params.applicantId, ...mark, revision: store.revision, published: true });
  });

  app.post("/api/notifications/sms", (req, res) => {
    const candidateId = String(req.body.candidateId);
    const key = `${candidateId}:sms:${req.body.type || "result"}`;
    if ([...store.notifications.entries()].some(([id]) => id === key)) return res.json({ delivered: true, duplicate: true });
    const duplicateSuffix = store.notifications.has(key) ? "-duplicate" : "";
    store.notifications.set(key + duplicateSuffix, { candidateId, channel: "sms", type: String(req.body.type || "result"), delivered: req.body.drop === true ? false : true });
    res.json({ delivered: !req.body.drop, duplicate: false });
  });

  app.post("/api/departments/notify", (req, res) => {
    const id = `${req.body.endpoint}:${store.revision}`;
    const previous = store.departmentDeliveries.get(id);
    if (previous?.delivered) return res.json({ duplicate: true, delivered: true });
    const delivery = previous || { endpoint: String(req.body.endpoint), revision: store.revision, delivered: false, attempts: 0 };
    delivery.attempts++;
    delivery.delivered = req.body.down !== true;
    store.departmentDeliveries.set(id, delivery);
    res.json({ delivered: delivery.delivered, attempts: delivery.attempts });
  });

  app.get("/api/trace/:correlationId", (req, res) =>
    res.json(store.bus.events.filter(e => e.correlationId === req.params.correlationId)));

  app.get("/api/events", (_req, res) => res.json(store.bus.events));

  return app;
}
