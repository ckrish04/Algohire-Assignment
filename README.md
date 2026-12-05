# ParikshaHub

ParikshaHub is a full-stack examination-platform prototype. It demonstrates PostgreSQL persistence and a transactional outbox, deterministic accessible allocation, Razorpay application payments, Twilio notifications, signed HTTPS department delivery, printed-answer OCR with manual review, resumable scan batches, attendance reconciliation, versioned scoring, immutable ranked result snapshots, PDF admit cards in S3-compatible object storage, and Redis-backed background queues. External providers remain disabled until their credentials and endpoints are configured.

## One-command setup

With Docker and Docker Compose installed, create and configure the local environment file, then start the services:

```powershell
if (-not (Test-Path .env)) { Copy-Item .env.example .env }
notepad .env
docker compose up --build -d
```

Add or replace the required values in `.env` before starting: PostgreSQL password, token-signing secret, and configured account passwords. Do not overwrite an existing `.env`; add the missing keys instead. `.env` is ignored by Git. Optional provider variables are documented in `.env.example`; leave them blank to use local simulators. Compose also starts a local S3-compatible emulator; its credentials are local development defaults and must not be used in a real deployment.

- API: http://localhost:3000
- Web UI: http://localhost:5173
- PostgreSQL: localhost:5432
- Redis: internal to the Compose network
- S3-compatible object storage: localhost:9000
- Workers: independent `admit-worker`, `scoring-worker`, and `domain-event-worker` services

Sign in at the Web UI to use the dashboard. Controllers can register candidates with an E.164 phone number, configure centres and answer keys, upload printed scans, manually review uncertain or handwritten sheets, allocate seats, score and publish results. Candidate services and Results & delivery expose their role-appropriate workflows. Each response is shown in the Activity details panel.

Without Docker, set `DATABASE_URL` (if using PostgreSQL), `AUTH_TOKEN_SECRET`, and `AUTH_USERS` in the process environment before starting the API:

```bash
npm install
npm run dev
```

The API serves demo data and no real personal data.

## Authentication

The API requires configured credentials and a 32-byte token-signing secret. Set `AUTH_TOKEN_SECRET` and `AUTH_USERS` in `.env` before starting Compose; copy the example and replace every password with a unique value of at least 16 characters. `AUTH_USERS` is a JSON array with `username`, `password`, and `role` fields. Candidate accounts must also include their own `applicantId`. Do not commit `.env` or use the example placeholders outside local development.

The login endpoint accepts a username and password and returns a one-hour signed bearer token:

```powershell
Invoke-RestMethod -Method Post http://localhost:3000/api/auth/login `
  -ContentType 'application/json' `
  -Body '{"username":"controller","password":"your-configured-password"}'
```

Attach the returned token to protected API requests with `Authorization: Bearer <token>`. Controller, finance, and department permissions are distinct; candidate tokens are restricted to the configured applicant ID. Login attempts are rate-limited per source address and username.

## Optional provider integrations

The application fee defaults to **₹100** (`APPLICATION_FEE_PAISE=10000`); change that value to configure another fee. This is a recommended default, not an assessment-mandated amount. The candidate checkout uses Razorpay Orders and Checkout, validates the checkout signature, confirms captured status with Razorpay, and accepts captured-payment webhooks signed over the raw request body. Configure `RAZORPAY_KEY_ID` and `RAZORPAY_KEY_SECRET` in `.env` to enable checkout; set `RAZORPAY_WEBHOOK_SECRET` to enable captured-payment webhooks. Without payment keys, live checkout is disabled and the staff-only demo payment remains available.

Twilio delivery requires `TWILIO_ACCOUNT_SID`, `TWILIO_AUTH_TOKEN`, and `TWILIO_SMS_FROM`; `TWILIO_WHATSAPP_FROM` enables WhatsApp fallback. Candidate phone numbers are required at registration and stored in E.164 format. The app attempts SMS first, then WhatsApp on failure or rate limiting. Provider acceptance is recorded; delivery receipts are not wired into the prototype.

For department delivery, set `DEPARTMENT_WEBHOOK_URL` to the configured HTTPS endpoint and `DEPARTMENT_WEBHOOK_SECRET` to a random secret of at least 32 characters. The API signs the exact JSON request body with HMAC-SHA256 and sends `X-ParikshaHub-Signature: sha256=<hex>`. The endpoint cannot be selected by an API caller. If the URL is unset, the local signed delivery simulator is used.

All provider credentials belong in the ignored local `.env`, never in source control or chat. The application does not send provider requests unless the corresponding provider configuration is present. Provider sandbox/live acceptance has not been run without account credentials.

## Answer-sheet OCR

The API container includes English Tesseract OCR. Upload PNG/JPEG sheets from Exam Operations; printed answers should follow the constrained format `1:A 2:B 3:C`. Automatic intake requires an active shift answer key, complete unambiguous answers, and OCR confidence of at least 75%. Handwritten sheets, corrupt images, low-confidence output, and incomplete or ambiguous answers go to manual review. Manual review displays the stored source image before corrections. This is printed-text OCR, not bubble-sheet OMR; verify every result before scoring.

## Tests

```bash
npm test
```

Tests cover payment/refund idempotency, deterministic allocation and capacity, batch resumption, manual review, attendance-based scoring exclusion, normalization and result lineage, merit rebuilds, messaging fallback, department retries, PDF generation, and 100 randomized allocation sequences.

## Scenario runner

```bash
npm run scenario -- all
npm run scenario -- 1
npm run scenario -- 2
npm run scenario -- 3
npm run scenario -- 4
npm run scenario -- 5
npm run scenario -- 7
npm run scenario -- 9
npm run scenario -- 10
npm run scenario -- 11
npm run scenario -- 13
npm run scenario -- 15
npm run scenario -- 16
npm run scenario -- 18
```

Seeded scenario scripts are repeatable and run against the live Express application.

For real Redis-backed worker processing, start the Compose stack and run:

```bash
npm run scenario:queues
```

It submits admit-card and scoring jobs to Redis, downloads a generated PDF, checks QR invalidation after a photo update, and verifies card persistence across an API restart.

To verify BullMQ recovers an active PDF job after the admit worker is terminated with `SIGKILL`, run this while Compose is up:

```bash
npm run scenario:worker-restart
```

To verify a 500-sheet scan batch resumes after the API is terminated mid-request, run:

```bash
npm run scenario:scan-crash
```

The live scenarios obtain a short-lived controller token inside the API container; they do not print or require copying account passwords.

To verify applicant/payment/seat/exam-record, scan-batch, attendance, normalization, result snapshot, and delivery persistence across API restarts, run this while Compose is up:

```bash
npm run scenario:postgres
```

## Load test

```bash
npm run load -- 1000
```

The load runner uses the in-memory Express prototype, not PostgreSQL or a CDN. A local sample on this Windows environment handled 10,000 result reads at 100 concurrent requests in about 27 seconds (roughly 369 requests/second); this is not a production capacity claim.

## Scale a worker

Scale each worker independently:

```bash
docker compose up --build --scale admit-worker=3 --scale scoring-worker=2 --scale domain-event-worker=2
```

Queue jobs use stable job IDs, five attempts with exponential backoff, and retained completed/failed job records.

## Current limitations

PostgreSQL persists applicants/payments, centres/allocations, objections/refunds, scan batches/attendance, answer and normalization versions, marks, immutable result revisions, notification attempts, department delivery receipts, and current admit-card metadata. Admit-card PDFs and scan images use the local S3-compatible emulator; QR verification only reports whether a token is current. Authentication uses configured credentials and signed short-lived tokens, but user provisioning and account recovery are not implemented. Provider workflows need sandbox testing, delivery callbacks, and production credential management. OCR does not support bubble-sheet OMR and handwriting always requires manual review. Peak-scale certification, public deployment, and walkthrough video remain incomplete. The local load result above is not a production benchmark. Do not use this prototype with real candidate data.

## Documents

- [Solution and decisions](docs/solution.md)
- [OpenAPI](docs/openapi.yaml)
- [Event catalogue](docs/events.md)
- [Operations](docs/operations.md)
