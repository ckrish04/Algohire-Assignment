# Events and Queues

BullMQ queues use Redis job IDs as idempotency keys. Completed and failed jobs remain available for status inspection. Retries are capped at five attempts with exponential backoff starting at one second; exhausted jobs remain failed for operator inspection.

| Queue | Producer | Consumer | Payload and retry |
|---|---|---|---|
| `admit-cards` | `POST /api/jobs/admit-cards` | Admit-card worker | `{ applicantId, candidateName, version }`; job ID uses a SHA-256 hash of the applicant ID |
| `scoring` | `POST /api/jobs/scoring` | Scoring worker | Sheet ID, answers, key/version, normalisation parameters; job ID includes SHA-256 hashes of the sheet ID and scoring payload |
| `domain-events` | PostgreSQL outbox relay | Domain-event worker | Versioned outbox event; `event-{eventId}` stable job ID; processed event IDs are stored in the inbox |

Both job endpoints return a queue and job ID. `GET /api/jobs/{queue}/{jobId}` reports waiting, active, completed, or failed state, result/error and attempts. Admit-card jobs currently produce artifact metadata and a QR payload, not a stored PDF. Application and payment writes also insert version-1 events into PostgreSQL's outbox in the same transaction. The local event bus remains in-process:

The API relay claims pending outbox rows with `FOR UPDATE SKIP LOCKED`, enqueues them on `domain-events` using `event-{eventId}` as the stable BullMQ job ID, and marks them published. The `domain-event-worker` inserts the event ID into `processed_events`; duplicate delivery is acknowledged without inserting another receipt. These receipts provide delivery deduplication, but do not yet trigger allocation or other business handlers.

| In-process event | Producer | Intended consumer |
|---|---|---|
| `application.created.v1` | Application | Allocation |
| `payment.confirmed.v1` | Payment | Allocation |
| `sheet.uploaded.v1` | Ingestion | Scoring |
| `result.published.v1` | Publication | Read model/Notification |
| `result.revised.v1` | Publication | Read model/Department |

## Compatibility

Breaking job payload changes should use a new task name/version and run consumers side by side. The current queues rely on BullMQ job IDs for duplicate submissions; generalized event version compatibility and domain-event replay tooling are not implemented.
