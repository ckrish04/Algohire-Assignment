# Events and Queues

BullMQ queues use Redis job IDs as idempotency keys. Completed and failed jobs remain available for status inspection. Retries are capped at five attempts with exponential backoff starting at one second; exhausted jobs remain failed for operator inspection.

| Queue | Producer | Consumer | Payload and retry |
|---|---|---|---|
| `admit-cards` | PostgreSQL outbox relay | Admit-card worker | Applicant/version, current seat and photo snapshot, verification token; stable versioned job ID |
| `scoring` | `POST /api/jobs/scoring` | Scoring worker | Sheet ID, answers, key/version, normalisation parameters; job ID includes SHA-256 hashes of the sheet ID and scoring payload |
| `domain-events` | PostgreSQL outbox relay | Domain-event worker | Registered event type/version; `event-{eventId}` stable job ID; typed handler receipt is committed to the inbox |

Queue submission endpoints return a queue and job ID. `GET /api/jobs/{queue}/{jobId}` reports waiting, active, completed, or failed state, result/error and attempts. Admit-card jobs create a PDF with the candidate photo, current seat, shift, version, and QR verification URL, then upload it to S3-compatible object storage. An API request only reserves the card and writes an `admit-card.requested.v1` outbox event; the dispatcher routes it to the admit-card queue. Photo and centre-change reissues use priority 1, ahead of bulk jobs at priority 10. Job IDs are stable by applicant and version. Application, payment, centre, allocation, sheet, answer-key, scoring, and result-publication writes also insert version-1 events into PostgreSQL's outbox in the same transaction. The local event bus remains in-process:

The API relay claims pending outbox rows with `FOR UPDATE SKIP LOCKED`, routes admit-card requests to their worker and other events to `domain-events` using `event-{eventId}` as the stable BullMQ job ID, and marks them published. The worker loads the canonical type/version from PostgreSQL, resolves a registered handler, and records the event type, version, and handler name in `processed_events`. Unknown types or versions fail explicitly and are retried. Duplicate delivery skips handler execution. `result.published` and `result.revised` rebuild the current result read model in the same transaction as the inbox receipt. Other current event handlers acknowledge aggregate changes that were completed atomically by their producers; automatic allocation, scoring, notification fan-out, and event replay are intentionally not inferred from those facts.

| Event | Producer | Consumer | Payload |
|---|---|---|---|
| `admit-card.requested.v1` | Admit-card API, photo update, or centre cancellation | Admit-card worker through `admit-cards` | `{ applicantId, version, urgent? }`; QR token and current candidate/seat data are loaded by the worker |
| `admit-card.generated.v1` | Admit-card worker | Domain-event worker (aggregate committed) | `{ applicantId, version }` |
| `admit-card.invalidated.v1` | Photo update or centre cancellation | Domain-event worker (aggregate committed) | `{ applicantId, version, reason }` |
| `admit-card.failed.v1` | Admit-card worker after final retry | Domain-event worker (aggregate committed) | `{ applicantId, version, reason }` |
| `objection.fee-paid.v1` | Objection submission | Domain-event worker (aggregate committed) | `{ objectionId, applicantId, question, amount }` |
| `objection.refunded.v1` | Upheld objection decision | Domain-event worker (aggregate committed) | `{ objectionId, refundId, amount }` |
| `objection.rejected.v1` | Rejected objection decision | Domain-event worker (aggregate committed) | `{ objectionId }` |
| `attendance.reconciled.v1` | Shift attendance reconciliation | Domain-event worker (aggregate committed) | `{ shift, present, absent }` |
| `sheet.uploaded.v1` | Single upload or scan-batch item | Domain-event worker (aggregate committed) | `{ sheetId, applicantId, uploadKey }` |
| `normalization.version-created.v1` | Normalization configuration API | Domain-event worker (aggregate committed) | `{ version, shifts }` |
| `result.schedule-set.v1` | Publication schedule API | Domain-event worker (aggregate committed) | `{ minute }` |
| `result.published.v1` | Scheduled publication | Domain-event worker (rebuild current result read model) | `{ revision, minute }` |
| `result.revised.v1` | Result correction | Domain-event worker (rebuild current result read model) | `{ revision, reason }` |
| `notification.delivered.v1` | SMS or WhatsApp provider/simulator accepted the message | Domain-event worker (aggregate committed) | `{ applicantId, type, revision, channel, attempts }` |
| `notification.failed.v1` | SMS or WhatsApp provider/simulator rejected the message | Domain-event worker (aggregate committed) | `{ applicantId, type, revision, channel, attempts }` |
| `department.delivery-failed.v1` | Configured department endpoint failed or simulator timed out | Domain-event worker (aggregate committed) | `{ endpoint, revision, attempts }` |
| `department.delivery-succeeded.v1` | Configured department endpoint acknowledged or simulator succeeded | Domain-event worker (aggregate committed) | `{ endpoint, revision, attempts }` |

Objection submissions are unique per applicant and question. A paid objection creates one simulated ₹100 payment ledger row in the same PostgreSQL transaction; an upheld decision creates at most one simulated refund row and outbox event. These records model idempotent gateway behavior locally; they do not call a real payment provider.

Scan batches persist a fixed expected item count and each accepted upload key. Replaying a processed item does not increment progress; callers resume a partial batch by resubmitting its ID, total, and remaining items. At shift reconciliation, all allocated candidates omitted from the complete present list are marked absent; absent sheets are never scored. Corrupt and manual-review sheets remain visible through the review queue until corrected.

Normalization configurations are append-only and each mark records the exact key and normalization versions used. Publication is gated against the stored scheduled minute and creates an immutable ranked snapshot; revisions create new snapshots, leaving previous revisions unchanged. The merit read model is rebuilt from the current snapshot and uses normalized score, raw score, application time, then applicant ID as deterministic tie-breakers.

Notification requests use `(applicant, type, revision)` as their idempotency key. SMS is limited to two attempts per candidate per minute; configured Twilio delivery falls back to WhatsApp when configured if SMS is rejected or rate-limited. A provider-accepted message is not a final delivery receipt. Department delivery stores the signed payload and retries a pending `(endpoint, revision)` without changing its HMAC signature. With credentials configured, it sends only to the configured HTTPS endpoint; otherwise it uses the local simulator. Printed PNG/JPEG sheets can be OCR-processed using the constrained `1:A 2:B` format. Low-confidence, handwritten, corrupt, incomplete, and ambiguous sheets remain in the manual-review queue with their source image stored privately.

| In-process event | Producer | Intended consumer |
|---|---|---|
| `application.created.v1` | Application | Allocation |
| `payment.confirmed.v1` | Payment | Allocation |
| `sheet.uploaded.v1` | Ingestion | Scoring |
| `result.published.v1` | Publication | Read model/Notification |
| `result.revised.v1` | Publication | Read model/Department |

## Compatibility

Breaking event payload changes must increment `event_version` and add a registered handler before producers emit the new version. The current registry supports version 1 only and rejects unsupported versions rather than interpreting them with a success-shaped fallback. The result read model can be rebuilt from immutable snapshots; generic replay of aggregate events and side effects is not implemented.
