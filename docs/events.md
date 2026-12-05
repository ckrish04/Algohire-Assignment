# Events and Queues

All events contain `id`, `type`, `version`, `correlationId`, `at`, and `payload`.

| Queue/topic | Producer | Consumer | Retry/DLQ |
|---|---|---|---|
| `application.created.v1` | Application | Allocation | 5 exponential retries, DLQ |
| `payment.confirmed.v1` | Payment | Allocation | Gateway transaction ID dedupe |
| `allocation.completed.v1` | Allocation | Admit-card | Job ID/checkpoint |
| `admit-card.invalidated.v1` | Admit-card | Card worker/QR | Applicant and card version dedupe |
| `sheet.uploaded.v1` | Ingestion | Scoring | Upload key dedupe |
| `key.revised.v1` | Answer-key | Scoring | Key version correlation |
| `score.completed.v1` | Scoring | Normalisation | Sheet/key/normalisation compound key |
| `result.published.v1` | Publication | Read model/Notification | Revision ID; outbox replay |
| `result.revised.v1` | Publication | Read model/Department | Revision ID |
| `objection.refunded.v1` | Objection | Finance | Objection ID exactly once |

## Compatibility

Consumers tolerate unknown fields and missing optional fields. Breaking payload changes use a new major version and run consumers side by side. Events arriving twice are deduplicated through aggregate IDs; events arriving late/out of order are validated against monotonically increasing versions.
