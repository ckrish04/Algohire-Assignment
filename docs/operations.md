# Operations Document

## Deployment

Docker Compose starts the API and Vite/NGINX web frontend. A production deployment should replace demo process state with PostgreSQL plus an outbox, Redis cache, RabbitMQ, and S3-compatible object storage. Deploy API replicas behind a load balancer and keep read models separate.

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

## Monitoring and alerts

Monitor queue age, DLQ size, payment mismatch, seat-count invariant, duplicate event rate, sheet backlog, publication readiness, read latency, and notification channel reach. Page on publication gate failure, payment aggregate mismatch, or department replay backlog.

## Approximate monthly cost

For a scaled-down/academic deployment: compute $100-300, managed PostgreSQL $100-250, Redis $50-100, object storage $20-50, CDN $50-200, broker $50-150, and notifications $500-2,000 subject to SMS/WhatsApp volume.
