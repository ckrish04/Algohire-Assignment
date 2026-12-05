# Operations Document

## Deployment

Docker Compose currently starts PostgreSQL, the API, NGINX frontend, Redis with AOF, and independent admit-card, scoring, and domain-event workers. Applicant/payment writes and their outbox events are persisted transactionally; the API relay dispatches those events and the event worker records deduplicated inbox receipts. Domain handlers, remaining domain persistence, object storage, authentication, and rebuildable read models are still needed. Other domain state currently resets when the API process restarts.

Scale worker replicas independently with `docker compose up --scale admit-worker=3 --scale scoring-worker=2 --scale domain-event-worker=2`.

## Admit-card release

- Allocate and reserve all seats atomically.
- Generate PDFs in a partitioned worker pool with job IDs and card versions.
- Use Redis or PostgreSQL keys for pending status and a CDN for completed PDFs.
- Priority queue: single-card/photo reissue before bulk generation.
- Worker checkpoints and idempotent object keys permit restart with no gaps or duplicates.

## Result day

- Freeze the candidate scoring snapshot and publish a revision atomically.
- Prewarm read-model records and CDN cache before the announced minute.
- Serve reads independently of scoring services.
- Scale result read replicas and Redis cache before publication.
- SMS is capped at the vendor rate. Track delivery receipts; schedule WhatsApp fallback for candidates not reached.

## Failure controls

- Outbox publishing prevents domain state/events divergence.
- Inbox IDs prevent duplicate event processing.
- Retry workers use exponential backoff and bounded DLQs.
- Department webhooks are signed and replayable after endpoint recovery.
- Corrupt images go to manual review/DLQ and do not block healthy sheets.

Domain-specific outbox handlers and object storage controls above are production requirements not yet implemented in this prototype.

## Monitoring and alerts

Monitor queue age, DLQ size, payment mismatch, seat-count invariant, duplicate event rate, sheet backlog, publication readiness, read latency, and notification channel reach. Page on publication gate failure, payment aggregate mismatch, or department replay backlog.

## Approximate monthly cost

For a scaled-down/academic deployment: compute $100-300, managed PostgreSQL $100-250, Redis $50-100, object storage $20-50, CDN $50-200, broker $50-150, and notifications $500-2,000 subject to SMS/WhatsApp volume.
