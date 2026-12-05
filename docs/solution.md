# Solution Document

## Requirements derived

- **Payment**: a callback and status query must converge on one payment aggregate keyed by application. Gateway callbacks and status checks are retries with the gateway transaction ID as an idempotency key.
- **Centre allocation**: district preference is primary, application time is secondary, and tie-breaking uses applicant ID for deterministic replay. Accessibility is an explicit constraint at assignment time.
- **Admit cards**: a card is immutable and versioned. A replacement or invalidation creates a new card version, while QR checks resolve only the current valid version.
- **Scoring**: a sheet is consumed once by upload key and can enter manual review. Final publication requires no readable sheet to remain pending.
- **Corrections**: publication and every correction are numbered snapshots. The department protocol retains signed, retryable revisions.
- **Privacy**: public interfaces are scoped to an applicant or omit personal fields; history and read models do not expose sheet answers outside authorised candidate roles.

## Conflicts and decisions

1. **Fast publication vs unreadable sheets**: unreadable sheets are excluded from machine scoring and are not silently assumed correct. Publication waits until all unreadable sheets are manually resolved; corrupt images become operator alerts and do not block other sheets.
2. **Accessibility vs minimum movement**: accessibility needs are checked before assigning a seat. For centre cancellation, candidates move only to a preferred-district alternative with spare capacity.
3. **Normalisation vs dropped questions**: the revised key is a versioned document. All dropped questions add +1 for every candidate before normalisation; multiple correct answers accept any listed option.
4. **SMS vs WhatsApp**: SMS is primary for throughput and WhatsApp is fallback after an unreached SMS is detected. Delivery acknowledgment is not assumed from send acceptance.

## Architecture

```text
React/Vite -> Express API -> PostgreSQL (applicants/payments + outbox)
                       |-> Redis/BullMQ queues -> admit-card worker
                                            |-> scoring worker
                                            \-> domain-event worker -> PostgreSQL inbox
```

The API is one deployable process for the domain demo. Redis-backed BullMQ workers provide independent background execution for admit-card metadata and scoring jobs. Domain modules own payment, allocation, scanning, key, publication, and notification state. The intended production split is:

- **Application/Payment**
- **Allocation/Admit-card**
- **Scanning/Scoring**
- **Answer-key/Result publication**
- **Notification gateway**
- **Department webhook**

## Queue and broker

BullMQ over Redis is used for background job queues because it provides durable job state, retries with exponential backoff, stable job IDs, and independent worker scaling with modest local setup. Redis AOF is enabled in Compose. Job results and failures are retained for inspection. Queue workers are `admit-worker`, `scoring-worker`, and `domain-event-worker`; `npm run scenario:queues` exercises the first two against the running stack.

Application creation and payment confirmation write PostgreSQL domain changes and outbox rows in the same transaction. The API relay claims rows with `FOR UPDATE SKIP LOCKED`, publishes stable event IDs to BullMQ, and marks them published in the database transaction. A domain-event worker records each event in the PostgreSQL inbox exactly once. Domain-specific event handlers are still pending. Centre, allocation, sheet, score, and result state remain in memory, so the system is not ready for horizontal API scaling or production use.

## Decision records

- **ADR-1 (partial):** Application and payment changes share a transaction with their outbox events, and delivery is idempotently recorded in an inbox. Domain handlers and other aggregates remain to be implemented.
- **ADR-2:** Allocate from a sorted snapshot and atomically reserve seats. Recompute only moved candidates on centre cancellation.
- **ADR-3:** Publish an immutable revision snapshot, not mutable live marks.
- **ADR-4:** Use a read model for public result lookups so result-day traffic can survive scoring worker failure.

## Scenario status

| Scenario | Status |
|---|---|
| PostgreSQL persistence/outbox | Pass: application/payment survive API restart; concurrent callbacks create one payment event; both events reach the inbox |
| 1 duplicate callback | Pass |
| 2 deterministic allocation | Pass |
| 4 admit-card recovery | Partial: Redis job survives all admit workers stopping and restarting; mid-generation process-kill/bulk-run gap test remains incomplete |
| 7 upload dedupe | Pass |
| 10 revised-key rescore | Demo pass |
| 3 cancellation | Demo pass |
| 5 photo reissue | Demo pass |
| 9 objections | Partial |
| 11 crash halfway | Design implemented as persisted job/checkpoint, not production worker |
| 12 read-model peak | Demo/load pass |
| 13 SMS fallback | Partial |
| 14 corrected revision | Demo |
| 15 attendance | Not implemented |
| 16 corrupt image | Partial |
| 17 event versioning | Version field/documented compatibility |
| 18 merit rebuild | Not implemented |

## Known bugs and limitations

This is an honest assessment prototype, not a production six-service deployment. Only applicants and payments currently use PostgreSQL; most domain state is still in-process. The live prototype prioritises invariants 1-7 and scenario replay.

AI was used to generate initial service skeletons and tests. Every automated fix was compiled and verified by the test suite.
