# Operations Document

## Deployment

Docker Compose starts PostgreSQL, the API, NGINX frontend, Redis with AOF, a persistent local S3-compatible emulator, and independent admit-card, scoring, and domain-event workers. Applicant/payment/centre/allocation, objection fee/refund ledgers, scan batches, attendance, notifications, department receipts, and exam-record writes (sheets, answer keys, versioned normalization, marks, and publication state) and their outbox events are persisted transactionally. Scan batches can be resumed by replaying the same batch ID and upload keys; `GET /api/scans/batches/{batchId}` reports progress. Shift attendance reconciliation marks every scheduled candidate missing from the present list absent, and both absent statuses and records prevent scoring. Printed PNG/JPEG scans use English Tesseract OCR with a constrained answer format; handwritten, corrupt, incomplete, ambiguous, and low-confidence sheets are stored for manual review. Publication is blocked until the stored scheduled minute; every publication/correction creates an immutable ranked snapshot, which backs the merit list and can rebuild the result read model. Razorpay, Twilio, and signed department HTTPS delivery are disabled unless their credentials/configuration are supplied; without them, staff demo payments and local delivery simulators remain available. Admit-card PDFs and scan images are written to object storage and card metadata is persisted in PostgreSQL. Objection payment/refund entries still simulate gateway success. The API requires configured credentials and a signing secret; role policies and candidate ownership are enforced on protected routes. The emulator is for local development; production should use managed S3-compatible storage, durable credentials, private buckets, and lifecycle/backup policies. Provider sandbox acceptance, final messaging delivery receipts, bubble-sheet OMR, and account provisioning/recovery remain incomplete.

Scale worker replicas independently with `docker compose up --scale admit-worker=3 --scale scoring-worker=2 --scale domain-event-worker=2`. Admission reissues receive BullMQ priority 1, ahead of default bulk generation priority 10. PostgreSQL outbox rows remain the durable source until a stable job ID is accepted by Redis; completed job records are retained for audit.

## Admit-card release

- Allocate and reserve all seats atomically.
- Generate PDFs in the admit-card worker pool with stable job IDs and card versions.
- Serve PDFs only through the API after checking the current card; QR verification checks the current random token without revealing candidate details.
- Use a private managed object-storage bucket and CDN in production; the local emulator is not sized for 9 lakh downloads.
- Priority queue: single-card/photo reissue before bulk generation.
- Worker checkpoints and idempotent object keys permit restart with no gaps or duplicates.

## Result day

- Freeze the candidate scoring snapshot and publish a revision atomically.
- Rebuild the PostgreSQL result read model from the immutable snapshot before release; a CDN/cache layer and prewarming workflow remain future work.
- The current result endpoint reads the PostgreSQL read-model table, but it does not yet meet the 20-lakh-lookup target independently of database capacity.
- Scale result read replicas and Redis cache before publication.
- SMS attempts are limited to two per candidate per minute. Configure Twilio to send SMS and, optionally, WhatsApp fallback; provider acceptance is recorded but delivery callbacks are not implemented.

## Failure controls

- Outbox publishing prevents domain state/events divergence.
- Inbox IDs prevent duplicate event processing.
- Retry workers use exponential backoff and bounded DLQs.
- Department deliveries store a stable HMAC signature and retry count for each revision. When configured, outbound requests use only the operator-configured HTTPS endpoint.
- Corrupt, handwritten, low-confidence, incomplete, and ambiguous scans go to manual review and do not block healthy sheets.

Domain-specific outbox handlers, high-scale result caching, and production object-storage controls above are not implemented in this prototype.

## Monitoring and alerts

Monitor queue age, DLQ size, payment mismatch, seat-count invariant, duplicate event rate, sheet backlog, publication readiness, read latency, and notification channel reach. Page on publication gate failure, payment aggregate mismatch, or department replay backlog.

## Approximate monthly cost

For a scaled-down/academic deployment: compute $100-300, managed PostgreSQL $100-250, Redis $50-100, object storage $20-50, CDN $50-200, broker $50-150, and notifications $500-2,000 subject to SMS/WhatsApp volume.
