import { createHash, createHmac } from "node:crypto";
import express from "express";
import cors from "cors";
import { AuthService } from "./auth.js";
import { Store } from "./store.js";
import { v4 as uuid } from "uuid";
import type { AdmitCard, AnswerKey, Centre, Sheet } from "./types.js";
import { hashJobIdPart, JobQueues, QUEUE_NAMES, scoringJobId, type AdmitCardJob, type QueueName, type ScoringJob } from "./jobs.js";
import { scoreAnswers } from "./scoring.js";
import type { NormalizationParameters } from "./scoring.js";
import type { NotificationSender, PostgresRepository } from "./database.js";
import { allocateApplicants, reassignCancelledCentre } from "./allocation.js";
import type { ObjectStorage } from "./object-storage.js";
import {
  createRazorpayOrder,
  getRazorpayCapturedPayment,
  getApplicationFeePaise,
  getPaymentProviderConfig,
  sendDepartmentWebhook,
  sendTwilioMessage,
  validateTwilioConfiguration,
  verifyRazorpayPaymentSignature,
  verifyRazorpayWebhookSignature
} from "./integrations.js";
import { isSupportedImage, parsePrintedAnswers, recognizePrintedAnswers } from "./ocr.js";

function parseScanSheet(value: unknown): Sheet | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const body = value as Record<string, unknown>;
  const id = typeof body.sheetId === "string" ? body.sheetId.trim() : "";
  const applicantId = typeof body.applicantId === "string" ? body.applicantId.trim() : "";
  const uploadKey = typeof body.uploadKey === "string" ? body.uploadKey.trim() : id;
  const shift = body.shift === undefined ? 1 : Number(body.shift);
  if (
    !id || !applicantId || !uploadKey ||
    !Number.isInteger(shift) || shift < 1 || shift > 3 ||
    !Array.isArray(body.answers) || !body.answers.every(answer => Number.isInteger(answer) && Number(answer) >= 0) ||
    (body.imageUrl !== undefined && typeof body.imageUrl !== "string")
  ) return undefined;
  return {
    id,
    applicantId,
    shift,
    answers: body.answers as number[],
    status: body.corrupt === true ? "corrupt" : body.manualReview === true ? "manual-review" : "pending",
    uploadKey,
    imageUrl: typeof body.imageUrl === "string" ? body.imageUrl : undefined
  };
}

function parseNormalizationParameters(value: unknown): NormalizationParameters[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const parsed: NormalizationParameters[] = [];
  for (const item of value) {
    if (!item || typeof item !== "object" || Array.isArray(item)) return undefined;
    const parameter = item as Record<string, unknown>;
    if (
      !Number.isInteger(parameter.shift) || Number(parameter.shift) < 1 || Number(parameter.shift) > 3 ||
      typeof parameter.shiftMean !== "number" || !Number.isFinite(parameter.shiftMean) ||
      typeof parameter.shiftStandardDeviation !== "number" ||
      !Number.isFinite(parameter.shiftStandardDeviation) || parameter.shiftStandardDeviation <= 0 ||
      typeof parameter.overallMean !== "number" || !Number.isFinite(parameter.overallMean) ||
      typeof parameter.overallStandardDeviation !== "number" ||
      !Number.isFinite(parameter.overallStandardDeviation) || parameter.overallStandardDeviation <= 0
    ) return undefined;
    parsed.push({
      shift: Number(parameter.shift),
      shiftMean: parameter.shiftMean,
      shiftStandardDeviation: parameter.shiftStandardDeviation,
      overallMean: parameter.overallMean,
      overallStandardDeviation: parameter.overallStandardDeviation
    });
  }
  if (
    parsed.length !== 3 ||
    new Set(parsed.map(parameter => parameter.shift)).size !== 3 ||
    ![1, 2, 3].every(shift => parsed.some(parameter => parameter.shift === shift))
  ) return undefined;
  return parsed.sort((a, b) => a.shift - b.shift);
}

export function createApp(
  store = new Store(),
  jobs?: JobQueues,
  database?: PostgresRepository,
  storage?: ObjectStorage,
  auth?: AuthService
) {
  const app = express();
  app.use(cors());
  app.post("/api/webhooks/razorpay", express.raw({ type: "application/json", limit: "1mb" }), async (req, res) => {
    let config;
    try {
      config = getPaymentProviderConfig();
    } catch {
      return res.status(503).json({ error: "Razorpay configuration is incomplete" });
    }
    if (!config?.webhookSecret) {
      return res.status(503).json({ error: "Razorpay webhook secret is not configured" });
    }
    const rawBody = Buffer.isBuffer(req.body) ? req.body : undefined;
    const signature = req.get("x-razorpay-signature");
    if (!rawBody || !signature ||
      !verifyRazorpayWebhookSignature(rawBody, signature, config.webhookSecret)) {
      return res.status(401).json({ error: "invalid Razorpay webhook signature" });
    }

    let event: unknown;
    try {
      event = JSON.parse(rawBody.toString("utf8"));
    } catch {
      return res.status(400).json({ error: "invalid webhook JSON" });
    }
    if (!event || typeof event !== "object" || Array.isArray(event)) {
      return res.status(400).json({ error: "invalid webhook event" });
    }
    const payload = (event as Record<string, unknown>).payload;
    const payment = payload && typeof payload === "object" && !Array.isArray(payload)
      ? (payload as Record<string, unknown>).payment
      : undefined;
    const entity = payment && typeof payment === "object" && !Array.isArray(payment)
      ? (payment as Record<string, unknown>).entity
      : undefined;
    if ((event as Record<string, unknown>).event !== "payment.captured") {
      return res.sendStatus(204);
    }
    if (!entity || typeof entity !== "object" || Array.isArray(entity)) {
      return res.status(400).json({ error: "captured payment data is missing" });
    }
    const captured = entity as Record<string, unknown>;
    if (typeof captured.order_id !== "string" || typeof captured.id !== "string" ||
      !Number.isSafeInteger(captured.amount) || captured.currency !== "INR") {
      return res.status(400).json({ error: "captured payment fields are invalid" });
    }
    const confirmed = database
      ? await database.confirmRazorpayPayment(captured.order_id, captured.id, Number(captured.amount))
      : (() => {
        const paymentEntry = [...store.payments.entries()].find(([, current]) =>
          current.razorpayOrderId === captured.order_id &&
          current.amountPaise === captured.amount
        );
        if (!paymentEntry) return undefined;
        const [applicantId, current] = paymentEntry;
        if (current.status === "paid" && current.gatewayId !== captured.id) return undefined;
        const idempotent = current.status === "paid";
        current.status = "paid";
        current.gatewayId = captured.id as string;
        return { applicantId, idempotent };
      })();
    if (!confirmed) return res.status(404).json({ error: "payment does not match a pending application order" });
    const applicant = store.applicants.get(confirmed.applicantId);
    if (applicant) applicant.paid = true;
    const currentPayment = store.payments.get(confirmed.applicantId);
    if (currentPayment) {
      currentPayment.status = "paid";
      currentPayment.gatewayId = captured.id as string;
    }
    if (!confirmed.idempotent) {
      store.bus.publish("payment.confirmed", {
        applicantId: confirmed.applicantId,
        gatewayId: captured.id
      });
    }
    res.json({ applicantId: confirmed.applicantId, status: "paid", idempotent: confirmed.idempotent });
  });
  app.use(express.json({ limit: "4mb" }));
  if (auth) app.use(auth.middleware());
  app.get("/api/health", (_req, res) => res.json({ ok: true, revision: store.revision }));

  const requestAdmitCard = async (applicantId: string, urgent = false, force = false) => {
    if (!jobs) return { ok: false, status: 503, error: "job queue is unavailable" } as const;
    const applicant = store.applicants.get(applicantId);
    if (!applicant) return { ok: false, status: 404, error: "applicant not found" } as const;
    if (!applicant.paid) return { ok: false, status: 409, error: "payment is required before card generation" } as const;
    const seat = store.seats.get(applicantId);
    if (!seat || !seat.valid) return { ok: false, status: 409, error: "a valid seat allocation is required" } as const;
    const reserved = database
      ? await database.reserveAdmitCard(applicantId, force)
      : undefined;
    if (database && !reserved) return { ok: false, status: 409, error: "a valid paid seat allocation is required" } as const;

    let card: AdmitCard;
    let verificationToken: string;
    if (reserved) {
      card = reserved.card;
      verificationToken = reserved.verificationToken;
      store.admitCards.set(applicantId, card);
      if (!reserved.shouldQueue) return { ok: true, card } as const;
    } else {
      const current = store.admitCards.get(applicantId);
      if (current?.status === "ready" && !force) return { ok: true, card: current } as const;
      card = {
        applicantId,
        version: (current?.version || 0) + 1,
        status: "generating"
      };
      verificationToken = uuid();
      store.admitCards.set(applicantId, card);
      store.admitCardTokens.set(verificationToken, { applicantId, version: card.version });
    }

    const jobId = `admit-pdf-${hashJobIdPart(applicantId)}-v${card.version}`;
    if (!database) {
      const baseUrl = process.env.PUBLIC_API_URL || "http://localhost:3000";
      const verificationUrl = new URL(
        `/api/admit-cards/verify/${verificationToken}`,
        baseUrl
      ).toString();
      const data: AdmitCardJob = {
        applicantId,
        candidateName: applicant.name,
        centreId: seat.centreId,
        shift: seat.shift,
        version: card.version,
        verificationToken,
        verificationUrl,
        photoUrl: applicant.photoUrl
      };
      await jobs.enqueue(
        QUEUE_NAMES.admitCards,
        "generate-admit-card",
        data,
        jobId,
        urgent ? 1 : 10
      );
    }
    return { ok: true, card, job: { jobId, queue: QUEUE_NAMES.admitCards } } as const;
  };

  app.post("/api/jobs/admit-cards", async (req, res) => {
    const applicantId = String(req.body.applicantId || "");
    const result = await requestAdmitCard(applicantId);
    if (!result.ok) return res.status(result.status).json({ error: result.error });
    if (!result.job) return res.json(result.card);
    res.status(202).json(result.job);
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

  app.post("/api/auth/login", async (req, res) => {
    if (!auth) return res.status(503).json({ error: "authentication is not configured" });
    const result = await auth.login(
      req.body.username,
      req.body.password,
      req.get("x-real-ip") || req.ip || req.socket.remoteAddress || "unknown"
    );
    if (!result) return res.status(401).json({ error: "invalid username or password" });
    if ("rateLimited" in result) return res.status(429).json({ error: "login rate limit exceeded" });
    res.json({
      token: result.token,
      role: result.user.role,
      applicantId: result.user.applicantId,
      expiresAt: result.user.expiresAt
    });
  });

  app.post("/api/applications", async (req, res) => {
    const phone = typeof req.body.phone === "string" ? req.body.phone.trim() : "";
    if (!/^\+[1-9]\d{7,14}$/.test(phone)) {
      return res.status(400).json({ error: "phone must be a valid E.164 number such as +14155552671" });
    }
    const id = String(req.body.id || `CAND-${uuid().slice(0, 8).toUpperCase()}`);
    const applicant = {
      id, name: String(req.body.name || "").trim(),
      phone,
      photoUrl: req.body.photoUrl,
      districtPreferences: Array.isArray(req.body.districtPreferences) ? req.body.districtPreferences : ["North"],
      accessibility: req.body.accessibility,
      applicationTime: String(req.body.applicationTime || store.clock().toISOString()),
      dateOfBirth: String(req.body.dateOfBirth || "2000-01-01"), paid: false
    };
    if (!applicant.name || applicant.name.length > 200) {
      return res.status(400).json({ error: "candidate name is required and must be at most 200 characters" });
    }
    if (database) await database.createApplicant(applicant);
    store.applicants.set(id, applicant);
    store.payments.set(id, { applicantId: id, status: "pending" });
    store.bus.publish("application.created", { applicantId: id });
    res.status(201).json(applicant);
  });

  app.post("/api/payments/:applicantId/callback", async (req, res) => {
    try {
      if (getPaymentProviderConfig()) {
        return res.status(403).json({ error: "simulated payment confirmation is disabled while Razorpay is configured" });
      }
    } catch {
      return res.status(503).json({ error: "Razorpay configuration is incomplete" });
    }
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

  app.post("/api/payments/:applicantId/order", async (req, res) => {
    let config;
    try {
      config = getPaymentProviderConfig();
    } catch {
      return res.status(503).json({ error: "Razorpay configuration is incomplete" });
    }
    if (!config) return res.status(503).json({ error: "Razorpay is not configured; demo payments remain available to staff" });
    const applicantId = req.params.applicantId;
    if (!store.applicants.has(applicantId)) return res.status(404).json({ error: "applicant not found" });
    const currentPayment = database
      ? await database.getPayment(applicantId)
      : store.payments.get(applicantId);
    if (!currentPayment) return res.status(404).json({ error: "payment record not found" });
    if (currentPayment.status === "paid") return res.status(409).json({ error: "application payment is already complete" });

    let amountPaise: number;
    try {
      amountPaise = getApplicationFeePaise();
    } catch {
      return res.status(503).json({ error: "APPLICATION_FEE_PAISE must be a valid amount of at least ₹1" });
    }
    const existing = database
      ? await database.getPaymentOrder(applicantId)
      : currentPayment.razorpayOrderId && currentPayment.amountPaise
        ? { orderId: currentPayment.razorpayOrderId, amountPaise: currentPayment.amountPaise }
        : undefined;
    let order = existing?.amountPaise === amountPaise ? existing : undefined;
    if (!order) {
      order = await createRazorpayOrder(config, applicantId, amountPaise);
      if (database) {
        const saved = await database.savePaymentOrder(applicantId, order.orderId, order.amountPaise);
        if (!saved) return res.status(409).json({ error: "payment order could not be attached to this application" });
      } else {
        const payment = store.payments.get(applicantId);
        if (!payment || payment.status !== "pending") return res.status(409).json({ error: "payment is no longer pending" });
        payment.razorpayOrderId = order.orderId;
        payment.amountPaise = order.amountPaise;
      }
    }
    res.json({
      keyId: config.keyId,
      orderId: order.orderId,
      amount: order.amountPaise,
      currency: "INR",
      applicantId
    });
  });

  app.post("/api/payments/:applicantId/verify", async (req, res) => {
    let config;
    try {
      config = getPaymentProviderConfig();
    } catch {
      return res.status(503).json({ error: "Razorpay configuration is incomplete" });
    }
    if (!config) return res.status(503).json({ error: "Razorpay is not configured" });
    const orderId = typeof req.body.razorpay_order_id === "string" ? req.body.razorpay_order_id : "";
    const paymentId = typeof req.body.razorpay_payment_id === "string" ? req.body.razorpay_payment_id : "";
    const signature = typeof req.body.razorpay_signature === "string" ? req.body.razorpay_signature : "";
    if (!orderId || !paymentId || !signature ||
      !verifyRazorpayPaymentSignature(orderId, paymentId, signature, config.keySecret)) {
      return res.status(400).json({ error: "payment verification signature is invalid" });
    }
    const applicantId = req.params.applicantId;
    const order = database
      ? await database.getPaymentOrder(applicantId)
      : (() => {
        const payment = store.payments.get(applicantId);
        return payment?.razorpayOrderId && payment.amountPaise
          ? { orderId: payment.razorpayOrderId, amountPaise: payment.amountPaise }
          : undefined;
      })();
    if (!order || order.orderId !== orderId) {
      return res.status(409).json({ error: "payment order does not belong to this application" });
    }
    const providerPayment = await getRazorpayCapturedPayment(config, paymentId);
    if (providerPayment.orderId !== orderId || providerPayment.amountPaise !== order.amountPaise ||
      providerPayment.currency !== "INR") {
      return res.status(400).json({ error: "Razorpay payment does not match the application order" });
    }
    if (providerPayment.status === "failed" || providerPayment.status === "refunded") {
      return res.status(409).json({ applicantId, status: providerPayment.status });
    }
    if (providerPayment.status !== "captured") {
      return res.status(202).json({ applicantId, status: providerPayment.status });
    }
    const confirmed = database
      ? await database.confirmRazorpayPayment(orderId, paymentId, order.amountPaise)
      : (() => {
        const payment = store.payments.get(applicantId);
        if (!payment || payment.razorpayOrderId !== orderId || payment.amountPaise !== order.amountPaise) return undefined;
        if (payment.status === "paid" && payment.gatewayId !== paymentId) return undefined;
        const idempotent = payment.status === "paid";
        payment.status = "paid";
        payment.gatewayId = paymentId;
        return { applicantId, idempotent };
      })();
    if (!confirmed) return res.status(409).json({ error: "payment could not be matched to the application order" });
    const applicant = store.applicants.get(applicantId);
    if (applicant) applicant.paid = true;
    const payment = store.payments.get(applicantId);
    if (payment) {
      payment.status = "paid";
      payment.gatewayId = paymentId;
    }
    if (!confirmed.idempotent) store.bus.publish("payment.confirmed", { applicantId, gatewayId: paymentId });
    res.json({ applicantId, status: "paid", idempotent: confirmed.idempotent });
  });

  app.get("/api/payments/:applicantId", async (req, res) => {
    const payment = database
      ? await database.getPayment(req.params.applicantId)
      : store.payments.get(req.params.applicantId);
    res.json(payment || { error: "not found" });
  });

  app.post("/api/centres", async (req, res) => {
    const c = req.body as Partial<Centre>;
    const id = typeof c.id === "string" ? c.id.trim() : "";
    const district = typeof c.district === "string" ? c.district.trim() : "";
    const centreSeats = Number(c.seats);
    const groundFloorSeats = Number(c.groundFloorSeats ?? 0);
    const scribeSeats = Number(c.scribeSeats ?? 0);
    if (
      !id || !district ||
      !Number.isInteger(centreSeats) || centreSeats < 1 ||
      !Number.isInteger(groundFloorSeats) || groundFloorSeats < 0 || groundFloorSeats > centreSeats ||
      !Number.isInteger(scribeSeats) || scribeSeats < 0 || scribeSeats > centreSeats
    ) {
      return res.status(400).json({ error: "centre ID, district, positive capacity, and valid accessibility capacities are required" });
    }
    const centre: Centre = {
      id,
      district,
      seats: centreSeats,
      groundFloorSeats,
      scribeSeats
    };
    if (database) await database.saveCentre(centre);
    store.centres.set(centre.id, centre);
    res.status(201).json(centre);
  });

  app.post("/api/allocate", async (_req, res) => {
    const seats = database
      ? await database.allocateSeats()
      : allocateApplicants([...store.applicants.values()], [...store.centres.values()]);
    store.seats.clear();
    for (const seat of seats) store.seats.set(seat.applicantId, seat);
    store.bus.publish("allocation.completed", { candidateCount: store.seats.size });
    res.json({ allocated: store.seats.size, seats: [...store.seats.values()] });
  });

  app.post("/api/centres/:centreId/cancel", async (req, res) => {
    const centreId = req.params.centreId;
    const previouslyAssigned = [...store.seats.values()]
      .filter(seat => seat.centreId === centreId && seat.valid)
      .map(seat => seat.applicantId);
    const result = database
      ? await database.cancelCentre(centreId)
      : {
        ...reassignCancelledCentre(
        [...store.seats.values()],
        store.applicants,
        [...store.centres.values()],
        centreId
        ),
        reissuedApplicantIds: [] as string[]
      };
    const { moved, seats } = result;
    store.centres.delete(centreId);
    store.seats.clear();
    for (const seat of seats) store.seats.set(seat.applicantId, seat);
    if (database) {
      for (const applicantId of result.reissuedApplicantIds) {
        const card = await database.getAdmitCard(applicantId);
        if (card) store.admitCards.set(applicantId, card);
      }
    } else {
      const candidates = previouslyAssigned.filter(applicantId => store.admitCards.has(applicantId));
      for (const applicantId of candidates) {
        const card = store.admitCards.get(applicantId);
        if (card) card.status = "invalid";
      }
      if (jobs) {
        await Promise.all(candidates.map(applicantId => requestAdmitCard(applicantId, true, true)));
      }
    }
    store.bus.publish("admit-card.invalidated", { centreId, moved });
    res.json({ moved });
  });

  app.get("/api/admit-cards/:applicantId", async (req, res) => {
    const id = req.params.applicantId;
    const card = database
      ? await database.getAdmitCard(id)
      : store.admitCards.get(id);
    if (!card) {
      if (jobs) {
        const request = await requestAdmitCard(id);
        if (!request.ok) return res.status(request.status).json({ error: request.error });
        if (request.card.status === "ready") return res.json(request.card);
        return res.status(202).json({
          status: request.card.status,
          version: request.card.version,
          jobId: request.job?.jobId
        });
      }
      store.admitCards.set(id, { applicantId: id, version: 1, status: "generating" });
      return res.status(202).json({ status: "generating", position: store.admissionCounter++ });
    }
    store.admitCards.set(id, card);
    if (card.status === "generating") {
      return res.status(202).json({
        status: card.status,
        version: card.version,
        jobId: `admit-pdf-${hashJobIdPart(id)}-v${card.version}`
      });
    }
    res.json(card);
  });

  app.post("/api/admit-cards/:applicantId/generate", async (req, res) => {
    const id = req.params.applicantId;
    if (jobs) {
      const request = await requestAdmitCard(id);
      if (!request.ok) return res.status(request.status).json({ error: request.error });
      if (request.job) return res.status(202).json(request.job);
      return res.json(request.card);
    }
    const previous = store.admitCards.get(id);
    if (previous?.status === "ready") return res.json(previous);
    if (previous) previous.status = "invalid";
    const card = { applicantId: id, version: (previous?.version || 0) + 1, status: "ready" as const, pdfUrl: `/api/admit-cards/${encodeURIComponent(id)}/pdf` };
    store.admitCards.set(id, card);
    res.json(card);
  });

  app.get("/api/admit-cards/verify/:token", async (req, res) => {
    const token = req.params.token;
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(token)) {
      return res.json({ valid: false });
    }
    const valid = database
      ? await database.isAdmitCardTokenValid(token)
      : (() => {
        const tokenData = store.admitCardTokens.get(token);
        return Boolean(tokenData && store.admitCards.get(tokenData.applicantId)?.version === tokenData.version &&
          store.admitCards.get(tokenData.applicantId)?.status === "ready");
      })();
    res.json({ valid });
  });

  app.get("/api/admit-cards/:applicantId/pdf", async (req, res) => {
    if (!database || !storage) return res.status(503).json({ error: "PDF storage is unavailable" });
    const key = await database.getAdmitCardPdfKey(req.params.applicantId);
    if (!key) return res.status(404).json({ error: "current admit card is not ready" });
    const pdf = await storage.get(key);
    res.type("application/pdf");
    res.setHeader("content-disposition", `inline; filename="admit-card-${hashJobIdPart(req.params.applicantId).slice(0, 12)}.pdf"`);
    res.send(pdf);
  });

  app.post("/api/admit-cards/photograph", async (req, res) => {
    const applicant = store.applicants.get(String(req.body.applicantId));
    if (!applicant) return res.status(404).json({ error: "applicant not found" });
    const photoUrl = String(req.body.photoUrl || "");
    if (!photoUrl || photoUrl.length > 3 * 1024 * 1024) {
      return res.status(400).json({ error: "photoUrl must contain a supported image or image data URL under 3 MiB" });
    }
    if (database) {
      const previous = await database.getAdmitCard(applicant.id);
      const updated = await database.updateApplicantPhoto(applicant.id, photoUrl);
      if (!updated) return res.status(404).json({ error: "applicant not found" });
      applicant.photoUrl = photoUrl;
      if (previous) {
        const current = await database.getAdmitCard(applicant.id);
        if (current) store.admitCards.set(applicant.id, current);
        return res.status(202).json({
          ...(current || previous),
          priority: "urgent"
        });
      }
      return res.json({ applicantId: applicant.id, photoUpdated: true, card: null });
    }
    applicant.photoUrl = photoUrl;
    const old = store.admitCards.get(applicant.id);
    if (old) old.status = "invalid";
    if (jobs) {
      const request = await requestAdmitCard(applicant.id, true, true);
      if (!request.ok) return res.status(request.status).json({ error: request.error });
      return res.status(202).json({ ...request.card, priority: "urgent" });
    }
    const card = { applicantId: applicant.id, version: (old?.version || 0) + 1, status: "ready" as const, pdfUrl: `/api/admit-cards/${encodeURIComponent(applicant.id)}/pdf` };
    store.admitCards.set(applicant.id, card);
    store.bus.publish("admit-card.invalidated", { applicantId: applicant.id, reason: "photo-updated" });
    res.json(card);
  });

  app.post("/api/scans/batches", async (req, res) => {
    const batchId = typeof req.body.batchId === "string" ? req.body.batchId.trim() : "";
    const totalItems = Number(req.body.totalItems);
    const inputs = req.body.sheets;
    if (
      !batchId || batchId.length > 200 ||
      !Number.isInteger(totalItems) || totalItems < 1 ||
      !Array.isArray(inputs) || inputs.length < 1 || inputs.length > 500 || inputs.length > totalItems
    ) {
      return res.status(400).json({ error: "batchId, positive totalItems, and 1-500 sheet records are required" });
    }
    const sheets = inputs.map(parseScanSheet);
    if (sheets.some((sheet): sheet is undefined => sheet === undefined)) {
      return res.status(400).json({ error: "each sheet requires valid IDs, shift, and integer answers" });
    }
    const validSheets = sheets as Sheet[];
    if (new Set(validSheets.map(sheet => sheet.uploadKey)).size !== validSheets.length) {
      return res.status(400).json({ error: "upload keys must be unique within a batch request" });
    }
    if (validSheets.some(sheet => !store.applicants.has(sheet.applicantId))) {
      return res.status(404).json({ error: "sheet applicant not found" });
    }

    let batch: { id: string; status: "processing" | "completed"; totalItems: number; processedItems: number };
    if (database) {
      const started = await database.beginScanBatch(batchId, totalItems);
      if (!started) return res.status(409).json({ error: "batchId already exists with a different totalItems value" });
      batch = started;
    } else {
      const existing = store.scanBatches.get(batchId);
      if (existing && existing.totalItems !== totalItems) {
        return res.status(409).json({ error: "batchId already exists with a different totalItems value" });
      }
      const next = existing || { status: "processing" as const, totalItems, processedItems: 0, uploadKeys: new Set<string>() };
      store.scanBatches.set(batchId, next);
      batch = { id: batchId, ...next };
    }

    const results: Array<{ sheetId: string; duplicate: boolean; status: Sheet["status"] }> = [];
    for (const sheet of validSheets) {
      if (store.attendance.get(`${sheet.applicantId}:${sheet.shift}`) === "absent") {
        sheet.status = "absent";
      }
      if (database) {
        const result = await database.processScanBatchItem(batchId, sheet);
        if (!result) return res.status(404).json({ error: "scan batch not found" });
        if ("conflict" in result) return res.status(409).json({ error: "scan batch is complete and cannot accept new items" });
        store.sheets.set(result.sheet.id, result.sheet);
        batch = result.batch;
        results.push({ sheetId: result.sheet.id, duplicate: result.duplicate, status: result.sheet.status });
      } else {
        const current = store.scanBatches.get(batchId)!;
        const prior = [...store.sheets.values()].find(candidate => candidate.uploadKey === sheet.uploadKey);
        if (prior && (prior.applicantId !== sheet.applicantId || prior.shift !== sheet.shift)) {
          return res.status(409).json({ error: "upload key is already associated with a different candidate or shift" });
        }
        if (current.uploadKeys.has(sheet.uploadKey)) {
          if (!prior) throw new Error("scan batch item is missing its sheet");
          results.push({ sheetId: prior.id, duplicate: true, status: prior.status });
          continue;
        }
        if (current.status === "completed" || current.processedItems >= totalItems) {
          return res.status(409).json({ error: "scan batch is complete and cannot accept new items" });
        }
        const saved = prior || sheet;
        if (!prior) {
          store.sheets.set(saved.id, saved);
          store.bus.publish("sheet.uploaded", { sheetId: saved.id, uploadKey: saved.uploadKey });
        }
        current.uploadKeys.add(sheet.uploadKey);
        current.processedItems++;
        current.status = current.processedItems === current.totalItems ? "completed" : "processing";
        batch = { id: batchId, ...current };
        results.push({ sheetId: saved.id, duplicate: Boolean(prior), status: saved.status });
      }
    }
    res.status(batch.status === "completed" ? 200 : 202).json({ batch, items: results });
  });

  app.get("/api/scans/batches/:batchId", async (req, res) => {
    const batch = database
      ? await database.getScanBatch(req.params.batchId)
      : (() => {
        const current = store.scanBatches.get(req.params.batchId);
        return current && {
          id: req.params.batchId,
          status: current.status,
          totalItems: current.totalItems,
          processedItems: current.processedItems
        };
      })();
    if (!batch) return res.status(404).json({ error: "scan batch not found" });
    res.json(batch);
  });

  app.post("/api/attendance/reconcile", async (req, res) => {
    const shift = Number(req.body.shift);
    const presentApplicantIds = req.body.presentApplicantIds;
    if (
      !Number.isInteger(shift) || shift < 1 || shift > 3 ||
      !Array.isArray(presentApplicantIds) ||
      !presentApplicantIds.every(id => typeof id === "string") ||
      new Set(presentApplicantIds).size !== presentApplicantIds.length
    ) {
      return res.status(400).json({ error: "shift and unique presentApplicantIds are required" });
    }
    const scheduled = [...store.seats.values()]
      .filter(seat => seat.valid && seat.shift === shift)
      .map(seat => seat.applicantId);
    if (presentApplicantIds.some((id: string) => !scheduled.includes(id))) {
      return res.status(400).json({ error: "present candidate is not allocated to this shift" });
    }
    const result = database
      ? await database.reconcileAttendance(shift, presentApplicantIds)
      : (() => {
        const present = new Set<string>(presentApplicantIds);
        const absent = scheduled.filter(id => !present.has(id));
        for (const applicantId of scheduled) {
          store.attendance.set(`${applicantId}:${shift}`, present.has(applicantId) ? "present" : "absent");
        }
        for (const sheet of store.sheets.values()) {
          if (sheet.shift !== shift || !scheduled.includes(sheet.applicantId)) continue;
          if (present.has(sheet.applicantId) && sheet.status === "absent") sheet.status = "pending";
          else if (!present.has(sheet.applicantId)) {
            sheet.status = "absent";
            store.marks.delete(sheet.applicantId);
          }
        }
        store.bus.publish("attendance.reconciled", { shift, present: present.size, absent: absent.length });
        return { shift, present: present.size, absent: absent.length };
      })();
    if (!result) return res.status(400).json({ error: "present candidate is not allocated to this shift" });
    for (const applicantId of scheduled) {
      store.attendance.set(
        `${applicantId}:${shift}`,
        presentApplicantIds.includes(applicantId) ? "present" : "absent"
      );
    }
    res.json(result);
  });

  app.get("/api/sheets/review-queue", async (req, res) => {
    const shift = req.query.shift === undefined ? undefined : Number(req.query.shift);
    if (shift !== undefined && (!Number.isInteger(shift) || shift < 1 || shift > 3)) {
      return res.status(400).json({ error: "shift must be an integer from 1 to 3" });
    }
    const sheets = database
      ? await database.listSheetsForReview(shift)
      : [...store.sheets.values()].filter(sheet =>
        (sheet.status === "corrupt" || sheet.status === "manual-review") &&
        (shift === undefined || sheet.shift === shift)
      );
    res.json({ sheets });
  });

  app.post("/api/sheets/upload", async (req, res) => {
    const sheet = parseScanSheet({
      ...req.body,
      sheetId: req.body.sheetId,
      uploadKey: req.body.uploadKey || req.body.sheetId
    });
    if (!sheet) return res.status(400).json({ error: "valid sheetId, applicantId, shift, and integer answers are required" });
    if (!store.applicants.has(sheet.applicantId)) return res.status(404).json({ error: "applicant not found" });
    if (store.attendance.get(`${sheet.applicantId}:${sheet.shift}`) === "absent") sheet.status = "absent";
    const result = database
      ? await database.createSheet(sheet)
      : (() => {
        const existing = [...store.sheets.values()].find(candidate => candidate.uploadKey === sheet.uploadKey);
        return existing
          ? { sheet: existing, duplicate: true }
          : { sheet, duplicate: false };
      })();
    if ("conflict" in result) {
      return res.status(409).json({ error: "upload key is already associated with a different candidate or shift" });
    }
    if (result.duplicate && (
      result.sheet.applicantId !== sheet.applicantId || result.sheet.shift !== sheet.shift
    )) {
      return res.status(409).json({ error: "upload key is already associated with a different candidate or shift" });
    }
    store.sheets.set(result.sheet.id, result.sheet);
    if (result.duplicate) {
      return res.json({ sheetId: result.sheet.id, duplicate: true, status: result.sheet.status });
    }
    store.bus.publish("sheet.uploaded", { sheetId: result.sheet.id, uploadKey: sheet.uploadKey });
    res.status(201).json({ sheetId: result.sheet.id, duplicate: false, status: result.sheet.status });
  });

  app.post("/api/scans/ocr", async (req, res) => {
    const applicantId = typeof req.body.applicantId === "string" ? req.body.applicantId.trim() : "";
    const shift = Number(req.body.shift);
    const uploadKey = typeof req.body.uploadKey === "string" && req.body.uploadKey.trim()
      ? req.body.uploadKey.trim()
      : uuid();
    const handwritten = req.body.handwritten === true;
    const imageData = typeof req.body.imageData === "string" ? req.body.imageData : "";
    const match = imageData.match(/^data:(image\/(?:png|jpeg));base64,([A-Za-z0-9+/]+={0,2})$/);
    if (!applicantId || !Number.isInteger(shift) || shift < 1 || shift > 3 ||
      uploadKey.length > 200 || !match || match[2].length > 2_800_000) {
      return res.status(400).json({ error: "applicantId, shift, uploadKey, and a PNG/JPEG data URL are required" });
    }
    if (!store.applicants.has(applicantId)) return res.status(404).json({ error: "applicant not found" });
    if (!storage) return res.status(503).json({ error: "scan image storage is unavailable" });

    const mimeType = match[1];
    const image = Buffer.from(match[2], "base64");
    if (image.length > 2 * 1024 * 1024 || image.toString("base64") !== match[2]) {
      return res.status(413).json({ error: "scan image must be valid base64 and no larger than 2 MiB" });
    }
    const validImage = isSupportedImage(image, mimeType);
    const key = [...store.keys.values()]
      .filter(answerKey => answerKey.shift === shift)
      .sort((a, b) => b.version - a.version)[0];
    let text = "";
    let confidence = 0;
    let answers: number[] = [];
    let status: Sheet["status"] = "manual-review";
    let ocrFailed = false;
    if (!validImage) {
      status = "corrupt";
      answers = Array(key?.answers.length || 0).fill(-1);
    } else if (handwritten) {
      answers = Array(key?.answers.length || 0).fill(-1);
    } else {
      let recognition: Awaited<ReturnType<typeof recognizePrintedAnswers>>;
      try {
        recognition = await recognizePrintedAnswers(image);
      } catch (error) {
        console.error("Printed answer OCR failed", error instanceof Error ? error.message : "unknown OCR error");
        ocrFailed = true;
        answers = Array(key?.answers.length || 0).fill(-1);
        recognition = { text: "", confidence: 0 };
      }
      text = recognition.text;
      confidence = recognition.confidence;
      const parsed = parsePrintedAnswers(text, key?.answers.length);
      answers = parsed.answers;
      if (key && confidence >= 75 && parsed.complete && !parsed.ambiguous) status = "pending";
    }
    if (store.attendance.get(`${applicantId}:${shift}`) === "absent") status = "absent";

    const extension = mimeType === "image/png" ? "png" : "jpg";
    const objectKey = `scans/${createHash("sha256").update(uploadKey).update(image).digest("hex")}.${extension}`;
    await storage.put(objectKey, image, mimeType);
    const sheet: Sheet = {
      id: `SCAN-${uuid().toUpperCase()}`,
      applicantId,
      shift,
      answers,
      status,
      uploadKey,
      imageUrl: objectKey
    };
    const result = database
      ? await database.createSheet(sheet)
      : (() => {
        const existing = [...store.sheets.values()].find(candidate => candidate.uploadKey === uploadKey);
        return existing
          ? { sheet: existing, duplicate: true }
          : { sheet, duplicate: false };
      })();
    if ("conflict" in result ||
      (result.duplicate && (result.sheet.applicantId !== applicantId || result.sheet.shift !== shift))) {
      return res.status(409).json({ error: "upload key is already associated with a different candidate or shift" });
    }
    store.sheets.set(result.sheet.id, result.sheet);
    if (!result.duplicate) {
      store.bus.publish("sheet.uploaded", { sheetId: result.sheet.id, uploadKey });
    }
    res.status(result.duplicate ? 200 : 201).json({
      sheetId: result.sheet.id,
      duplicate: result.duplicate,
      status: result.sheet.status,
      confidence,
      recognizedText: text,
      reviewReason: handwritten
        ? "handwritten answers require manual review"
        : !validImage
          ? "image data is corrupt"
          : ocrFailed
            ? "OCR could not process this image; inspect the source and correct it manually"
          : !key
            ? "no answer key is configured for this shift"
            : status === "manual-review"
              ? "OCR confidence is low, answers are incomplete, or answer marks are ambiguous"
              : undefined
    });
  });

  app.get("/api/sheets/:sheetId/image", async (req, res) => {
    if (!storage) return res.status(503).json({ error: "scan image storage is unavailable" });
    const sheet = store.sheets.get(req.params.sheetId);
    if (!sheet?.imageUrl || !/^scans\/[a-f0-9]{64}\.(?:png|jpg)$/.test(sheet.imageUrl)) {
      return res.status(404).json({ error: "scan image not found" });
    }
    const image = await storage.get(sheet.imageUrl);
    res.set("Content-Type", sheet.imageUrl.endsWith(".png") ? "image/png" : "image/jpeg");
    res.set("Cache-Control", "private, no-store");
    res.send(image);
  });

  app.post("/api/sheets/:sheetId/review", async (req, res) => {
    if (!Array.isArray(req.body.answers) || !req.body.answers.every((answer: unknown) =>
      Number.isInteger(answer) && Number(answer) >= 0
    )) {
      return res.status(400).json({ error: "review answers must be non-negative integers" });
    }
    const sheet = database
      ? await database.reviewSheet(req.params.sheetId, req.body.answers)
      : store.sheets.get(req.params.sheetId);
    if (!sheet) return res.status(404).json({ error: "sheet not found" });
    sheet.answers = req.body.answers;
    sheet.status = "pending";
    store.sheets.set(sheet.id, sheet);
    res.json(sheet);
  });

  app.post("/api/answer-keys", async (req, res) => {
    const answers = req.body.answers;
    const version = Number(req.body.version ?? 1);
    const shift = Number(req.body.shift ?? 1);
    if (
      !Number.isInteger(version) || version < 1 ||
      !Number.isInteger(shift) || shift < 1 || shift > 3 ||
      !Array.isArray(answers) || answers.length === 0 ||
      !answers.every((answer: unknown) =>
        answer === null ||
        (Array.isArray(answer) && answer.length > 0 &&
          answer.every(option => Number.isInteger(option) && Number(option) >= 0))
      )
    ) {
      return res.status(400).json({ error: "valid version, shift, and non-empty answer options are required" });
    }
    const key: AnswerKey = { id: uuid(), version, shift, answers };
    const savedKey = database ? await database.saveAnswerKey(key) : key;
    store.keys.set(`${savedKey.shift}:${savedKey.version}`, savedKey);
    res.status(201).json(savedKey);
  });

  app.post("/api/normalization-versions", async (req, res) => {
    const version = Number(req.body.version);
    const parameters = parseNormalizationParameters(req.body.parameters);
    if (!Number.isInteger(version) || version < 1 || !parameters) {
      return res.status(400).json({ error: "version and valid parameters for shifts 1, 2, and 3 are required" });
    }
    if (database) {
      const saved = await database.saveNormalizationVersion(version, parameters);
      if (!saved) return res.status(409).json({ error: "normalization versions must increase and cannot be overwritten" });
    } else {
      const latestVersion = Math.max(...store.normalizationVersions.keys());
      if (version <= latestVersion) {
        return res.status(409).json({ error: "normalization versions must increase and cannot be overwritten" });
      }
      store.normalizationVersions.set(version, parameters);
    }
    res.status(201).json({ version, parameters });
  });

  app.post("/api/objections", async (req, res) => {
    const applicantId = String(req.body.applicantId || "");
    const question = Number(req.body.question);
    if (!applicantId || !Number.isInteger(question) || question < 1) {
      return res.status(400).json({ error: "applicantId and a positive integer question are required" });
    }
    if (!store.applicants.has(applicantId)) return res.status(404).json({ error: "applicant not found" });
    const payment = database
      ? await database.getPayment(applicantId)
      : store.payments.get(applicantId);
    if (payment?.status !== "paid") return res.status(409).json({ error: "payment is required to file an objection" });

    if (database) {
      const result = await database.createObjection(applicantId, question);
      if (!result) return res.status(409).json({ error: "payment is required to file an objection" });
      store.objections.set(result.objection.id, {
        applicantId: result.objection.applicantId,
        question: result.objection.question,
        fee: result.objection.fee,
        paid: result.objection.paid,
        status: result.objection.status,
        refunded: result.objection.refunded,
        refundId: result.objection.refundId
      });
      return res.status(result.duplicate ? 200 : 201).json({ ...result.objection, duplicate: result.duplicate });
    }

    const existing = [...store.objections.entries()].find(([, objection]) =>
      objection.applicantId === applicantId && objection.question === question
    );
    if (existing) return res.json({ id: existing[0], ...existing[1], duplicate: true });

    const id = uuid();
    const objection = { applicantId, question, fee: 100 as const, paid: true as const, status: "pending" as const, refunded: false };
    store.objections.set(id, objection);
    store.bus.publish("objection.fee-paid", { objectionId: id, applicantId, question, amount: 100 });
    res.status(201).json({ id, ...objection, duplicate: false });
  });

  app.post("/api/objections/:id/decide", async (req, res) => {
    if (req.body.status !== "upheld" && req.body.status !== "rejected") {
      return res.status(400).json({ error: "status must be upheld or rejected" });
    }
    if (database) {
      const result = await database.decideObjection(req.params.id, req.body.status);
      if (!result) return res.status(404).json({ error: "objection not found" });
      store.objections.set(req.params.id, {
        applicantId: result.objection.applicantId,
        question: result.objection.question,
        fee: result.objection.fee,
        paid: result.objection.paid,
        status: result.objection.status,
        refunded: result.objection.refunded,
        refundId: result.objection.refundId
      });
      return res.json({ ...result.objection, idempotent: result.idempotent });
    }
    const objection = store.objections.get(req.params.id);
    if (!objection) return res.status(404).json({ error: "objection not found" });
    if (objection.status !== "pending") return res.json({ id: req.params.id, ...objection, idempotent: true });
    objection.status = req.body.status;
    if (req.body.status === "upheld") {
      objection.refunded = true;
      objection.refundId = uuid();
      store.bus.publish("objection.refunded", { objectionId: req.params.id, refundId: objection.refundId, amount: 100 });
    } else {
      store.bus.publish("objection.rejected", { objectionId: req.params.id });
    }
    res.json({ id: req.params.id, ...objection, idempotent: false });
  });

  app.post("/api/score", async (_req, res) => {
    if (database) {
      const scored = await database.scoreSheets();
      const examState = await database.loadExamState();
      store.sheets.clear();
      store.marks.clear();
      for (const sheet of examState.sheets) store.sheets.set(sheet.id, sheet);
      for (const mark of examState.marks) {
        store.marks.set(mark.applicantId, {
          raw: mark.raw,
          normalised: mark.normalised,
          wrong: mark.wrong,
          keyVersion: mark.keyVersion,
          normalizationVersion: mark.normalizationVersion,
          sheetId: mark.sheetId
        });
      }
      res.json({ scored });
      return;
    }
    const revisedKeys = [...store.keys.values()].sort((a, b) => b.version - a.version);
    const normalizationVersion = Math.max(...store.normalizationVersions.keys());
    const normalizationParameters = store.normalizationVersions.get(normalizationVersion);
    let scored = 0;
    for (const sheet of store.sheets.values()) {
      if (
        sheet.status === "corrupt" || sheet.status === "manual-review" || sheet.status === "absent" ||
        store.attendance.get(`${sheet.applicantId}:${sheet.shift}`) === "absent"
      ) continue;
      const key = revisedKeys.find(k => k.shift === sheet.shift);
      if (!key) continue;
      const normalization = normalizationParameters?.find(parameter => parameter.shift === sheet.shift);
      if (!normalization) throw new Error(`normalization parameters are missing for shift ${sheet.shift}`);
      const score = scoreAnswers(sheet.answers, {
        answers: key.answers,
        keyVersion: key.version,
        normalizationVersion,
        shiftMean: normalization.shiftMean,
        shiftStandardDeviation: normalization.shiftStandardDeviation,
        overallMean: normalization.overallMean,
        overallStandardDeviation: normalization.overallStandardDeviation
      });
      store.marks.set(sheet.applicantId, { ...score, sheetId: sheet.id });
      sheet.status = "scored";
      scored++;
    }
    res.json({ scored });
  });

  app.post("/api/results/schedule", async (req, res) => {
    const requestedMinute = req.body.publishMinute;
    if (typeof requestedMinute !== "string" || !Number.isFinite(Date.parse(requestedMinute))) {
      return res.status(400).json({ error: "publishMinute must be a valid ISO date-time" });
    }
    if (database) {
      const publishMinute = await database.setPublishMinute(new Date(requestedMinute).toISOString());
      if (!publishMinute) return res.status(409).json({ error: "results are already published" });
      store.publishMinute = publishMinute;
      return res.json({ publishMinute });
    }
    if (store.published) return res.status(409).json({ error: "results are already published" });
    store.publishMinute = new Date(requestedMinute).toISOString();
    res.json({ publishMinute: store.publishMinute });
  });

  app.post("/api/results/publish", async (_req, res) => {
    if (database) {
      const result = await database.publishResults();
      if (result && "blocked" in result) {
        return res.status(425).json({ error: "results cannot be published before the scheduled minute", minute: result.minute });
      }
      if (!result) return res.status(409).json({ error: "not every readable sheet is scored" });
      store.publishMinute = result.minute;
      store.published = true;
      store.revision = result.revision;
      store.bus.publish("result.published", { revision: result.revision, minute: result.minute });
      return res.json(result);
    }
    if (Date.parse(store.publishMinute) > store.clock().getTime()) {
      return res.status(425).json({ error: "results cannot be published before the scheduled minute", minute: store.publishMinute });
    }
    const everySheet = [...store.sheets.values()].every(s => s.status === "scored" || s.status === "corrupt" || s.status === "absent");
    if (!everySheet) return res.status(409).json({ error: "not every readable sheet is scored" });
    store.published = true;
    store.revision++;
    store.snapshotResults(store.revision);
    store.bus.publish("result.published", { revision: store.revision, minute: store.publishMinute });
    res.json({ published: true, revision: store.revision, minute: store.publishMinute });
  });

  app.post("/api/results/revise", async (req, res) => {
    const reason = String(req.body.reason || "Correction");
    if (database) {
      const result = await database.reviseResults(reason);
      if (!result) return res.status(409).json({ error: "results must be published and all sheets finalized before revision" });
      store.revision = result.revision;
      store.published = true;
      store.bus.publish("result.revised", { revision: result.revision, reason });
      return res.json(result);
    }
    if (!store.published || [...store.sheets.values()].some(sheet =>
      sheet.status !== "scored" && sheet.status !== "corrupt" && sheet.status !== "absent"
    )) {
      return res.status(409).json({ error: "results must be published and all sheets finalized before revision" });
    }
    store.revision++;
    store.snapshotResults(store.revision);
    store.published = true;
    store.bus.publish("result.revised", { revision: store.revision, reason });
    res.json({ revision: store.revision, reason });
  });

  app.get("/api/results/:applicantId", async (req, res) => {
    if (database) {
      const result = await database.getResult(req.params.applicantId);
      if (!result.published) return res.status(404).json({ error: "result not yet published" });
      if (!result.mark) return res.status(404).json({ error: "mark not found" });
      return res.json({
        ...result.mark,
        revision: result.revision,
        published: true
      });
    }
    if (!store.published) return res.status(404).json({ error: "result not yet published" });
    const mark = store.resultSnapshots.get(store.revision)?.get(req.params.applicantId);
    if (!mark) return res.status(404).json({ error: "mark not found" });
    res.json({ ...mark, revision: store.revision, published: true });
  });

  app.get("/api/merit", async (_req, res) => {
    if (database) {
      const merit = await database.getMerit();
      if (!merit.published) return res.status(404).json({ error: "results not yet published" });
      return res.json(merit);
    }
    if (!store.published) return res.status(404).json({ error: "results not yet published" });
    res.json({
      published: true,
      revision: store.revision,
      results: [...(store.resultSnapshots.get(store.revision)?.values() || [])]
    });
  });

  app.post("/api/results/read-model/rebuild", async (_req, res) => {
    if (database) return res.json(await database.rebuildResultReadModel());
    if (!store.published) return res.status(409).json({ error: "results must be published before the read model is rebuilt" });
    const results = [...(store.resultSnapshots.get(store.revision)?.values() || [])];
    res.json({ revision: store.revision, rebuilt: results.length });
  });

  app.post("/api/notifications/sms", async (req, res) => {
    const candidateId = typeof req.body.candidateId === "string" ? req.body.candidateId.trim() : "";
    const type = typeof req.body.type === "string" && req.body.type ? req.body.type : "result";
    const revision = req.body.revision === undefined ? store.revision : Number(req.body.revision);
    if (!candidateId || candidateId.length > 200 || !type || type.length > 100 ||
      !Number.isInteger(revision) || revision < 0) {
      return res.status(400).json({ error: "candidateId and non-negative integer revision are required" });
    }
    let twilioEnabled: boolean;
    try {
      twilioEnabled = validateTwilioConfiguration();
    } catch {
      return res.status(503).json({ error: "Twilio configuration is incomplete" });
    }
    const applicant = store.applicants.get(candidateId);
    if (twilioEnabled && !applicant?.phone) {
      return res.status(409).json({ error: "candidate must have a phone number before Twilio delivery" });
    }
    if (database) {
      const sender: NotificationSender | undefined = twilioEnabled
        ? (phone, channel) => {
          if (!phone) throw new Error("candidate phone number is required for Twilio delivery");
          return sendTwilioMessage(phone, channel);
        }
        : undefined;
      const delivery = await database.sendNotification(
        candidateId, type, revision,
        !twilioEnabled && req.body.drop === true,
        !twilioEnabled && req.body.whatsappDrop === true,
        sender
      );
      if (!delivery) return res.status(404).json({ error: "candidate not found or notification key conflicts" });
      return res.json(delivery);
    }
    if (!applicant) return res.status(404).json({ error: "candidate not found" });
    const key = JSON.stringify([candidateId, type, revision]);
    const previous = store.notifications.get(key);
    if (previous?.delivered) {
      return res.json({
        delivered: true, duplicate: true, channel: previous.channel, attempts: previous.attempts
      });
    }
    const now = store.clock().getTime();
    const recent = (store.smsAttemptTimes.get(candidateId) || []).filter(time => time > now - 60_000);
    const rateLimited = recent.length >= 2;
    recent.push(now);
    store.smsAttemptTimes.set(candidateId, recent);
    const smsResult = twilioEnabled && !rateLimited
      ? await sendTwilioMessage(applicant.phone!, "sms")
      : undefined;
    const smsDelivered = !rateLimited && (twilioEnabled
      ? smsResult?.delivered === true
      : req.body.drop !== true);
    const whatsappResult = !smsDelivered && twilioEnabled
      ? await sendTwilioMessage(applicant.phone!, "whatsapp")
      : undefined;
    const delivered = smsDelivered || (twilioEnabled
      ? whatsappResult?.delivered === true
      : req.body.whatsappDrop !== true);
    const channel = smsDelivered ? "sms" : "whatsapp";
    const attempts = (previous?.attempts || 0) + (smsDelivered ? 1 : 2);
    store.notifications.set(key, { candidateId, channel, type, revision, delivered, attempts });
    store.bus.publish(delivered ? "notification.delivered" : "notification.failed", {
      candidateId, type, revision, channel, attempts
    });
    res.json({ delivered, duplicate: false, channel, attempts });
  });

  app.post("/api/departments/notify", async (req, res) => {
    const configuredEndpoint = process.env.DEPARTMENT_WEBHOOK_URL;
    let endpoint = typeof req.body.endpoint === "string" ? req.body.endpoint.trim() : "";
    if (configuredEndpoint) {
      let url: URL;
      try {
        url = new URL(configuredEndpoint);
      } catch {
        return res.status(503).json({ error: "DEPARTMENT_WEBHOOK_URL is invalid" });
      }
      if (url.protocol !== "https:" || url.username || url.password) {
        return res.status(503).json({ error: "DEPARTMENT_WEBHOOK_URL must be an HTTPS URL without embedded credentials" });
      }
      if (!process.env.DEPARTMENT_WEBHOOK_SECRET || process.env.DEPARTMENT_WEBHOOK_SECRET.length < 32) {
        return res.status(503).json({ error: "DEPARTMENT_WEBHOOK_SECRET must contain at least 32 characters" });
      }
      if (endpoint && endpoint !== configuredEndpoint && endpoint !== "department-simulator") {
        return res.status(400).json({ error: "configured department webhook endpoint cannot be overridden" });
      }
      endpoint = configuredEndpoint;
    }
    const revision = req.body.revision === undefined ? store.revision : Number(req.body.revision);
    if (!endpoint || endpoint.length > (configuredEndpoint ? 2048 : 200) ||
      !Number.isInteger(revision) || revision < 1) {
      return res.status(400).json({ error: "endpoint and a positive result revision are required" });
    }
    const merit = database
      ? await database.getMerit()
      : {
        published: store.published,
        revision: store.revision,
        results: [...(store.resultSnapshots.get(store.revision)?.values() || [])]
      };
    if (!merit.published || revision !== merit.revision) {
      return res.status(409).json({ error: "only the current published result revision can be delivered" });
    }
    const payload = { revision, results: merit.results };
    const secret = process.env.DEPARTMENT_WEBHOOK_SECRET || "local-dev-only-secret";
    const signature = createHmac("sha256", secret).update(JSON.stringify(payload)).digest("hex");
    if (database) {
      const delivery = await database.deliverDepartmentNotification(
        endpoint,
        revision,
        payload,
        signature,
        req.body.down === true,
        configuredEndpoint
          ? () => sendDepartmentWebhook(configuredEndpoint, payload, signature)
          : undefined
      );
      if (!delivery) return res.status(409).json({ error: "delivery key conflicts with an existing payload" });
      return res.json(delivery);
    }
    const id = `${endpoint}:${revision}`;
    const previous = store.departmentDeliveries.get(id);
    if (previous?.delivered) {
      return res.json({ delivered: true, duplicate: true, attempts: previous.attempts, signature: previous.signature });
    }
    const remoteDelivered = configuredEndpoint
      ? await sendDepartmentWebhook(configuredEndpoint, payload, signature)
      : req.body.down !== true;
    const delivery = previous || { endpoint, revision, delivered: false, attempts: 0, signature, payload };
    delivery.attempts++;
    delivery.delivered = remoteDelivered;
    store.departmentDeliveries.set(id, delivery);
    store.bus.publish(delivery.delivered ? "department.delivery-succeeded" : "department.delivery-failed", {
      endpoint, revision, attempts: delivery.attempts
    });
    res.json({
      delivered: delivery.delivered, duplicate: false, attempts: delivery.attempts, signature: delivery.signature
    });
  });

  app.get("/api/trace/:correlationId", (req, res) =>
    res.json(store.bus.events.filter(e => e.correlationId === req.params.correlationId)));

  app.get("/api/events", (_req, res) => res.json(store.bus.events));

  return app;
}
