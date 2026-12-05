# Solution Document

## Requirements derived

- **Payment**: a Razorpay order is tied to one application and configured fee. Checkout signatures are verified, but the application is marked paid only after Razorpay reports a captured payment or a signed captured webhook arrives.
- **Centre allocation**: district preference is primary, application time is secondary, and tie-breaking uses applicant ID for deterministic replay. Accessibility is an explicit constraint at assignment time.
- **Admit cards**: a card is immutable and versioned. A replacement or invalidation creates a new card version, while QR checks resolve only the current valid version.
- **Scanning/scoring**: scan batches can resume by batch ID and upload key. Printed answer text uses constrained OCR; handwritten, corrupt, incomplete, ambiguous, or low-confidence sheets are held for correction, and reconciled absences are excluded from scoring.
- **Objections**: one ₹100 simulated fee is charged per applicant/question; an upheld objection receives one durable simulated refund.
- **Corrections**: publication and every correction are numbered snapshots. The department protocol retains signed, retryable revisions.
- **Privacy**: public interfaces are scoped to an applicant or omit personal fields; history and read models do not expose sheet answers outside authorised candidate roles.

## Conflicts and decisions

1. **Fast publication vs unreadable sheets**: unreadable sheets are excluded from machine scoring and are not silently assumed correct. Publication waits until all unreadable sheets are manually resolved; corrupt images become operator alerts and do not block other sheets.
2. **Accessibility vs minimum movement**: accessibility needs are checked before assigning a seat. For centre cancellation, candidates move only to a preferred-district alternative with spare capacity.
3. **Normalisation vs dropped questions**: the revised key is a versioned document. All dropped questions add +1 for every candidate before normalisation; multiple correct answers accept any listed option.
4. **SMS vs WhatsApp**: SMS is primary and WhatsApp is fallback after provider rejection or rate limiting. Provider acceptance is not treated as a final delivery receipt.
5. **Fee amount**: the assessment did not specify the application fee. ₹100 (10,000 paise), matching the existing objection fee, is the configurable recommendation; deployments can override it with `APPLICATION_FEE_PAISE`.

## Architecture

```text
React/Vite -> Express API -> PostgreSQL (applications/payments/allocations/exam records + outbox)
                       |-> Redis/BullMQ queues -> admit-card worker -> S3-compatible object store
                                            |-> scoring worker
                                            \-> domain-event worker -> PostgreSQL inbox
```

The API is one deployable process for the domain demo. Redis-backed BullMQ workers provide independent background execution for versioned PDF admit cards and scoring jobs. PDFs are stored in the local S3-compatible emulator and served through an API endpoint that only exposes the current valid card. A random QR token resolves to a status-only check, so a photo or seat change revokes old QR codes immediately. Domain modules own payment, allocation, scanning, attendance, objection ledger, key, publication, and notification state. The intended production split is:

- **Application/Payment**
- **Allocation/Admit-card**
- **Scanning/Scoring**
- **Answer-key/Result publication**
- **Notification gateway**
- **Department webhook**

## Queue and broker

BullMQ over Redis is used for background job queues because it provides durable job state, retries with exponential backoff, stable job IDs, and independent worker scaling with modest local setup. Redis AOF is enabled in Compose. Job results and failures are retained for inspection. Queue workers are `admit-worker`, `scoring-worker`, and `domain-event-worker`; `npm run scenario:queues` exercises the first two against the running stack.

Application, payment, centre, allocation, scan-batch item, attendance, objection, answer-key, normalization, scoring, result-publication, and admit-card reservation changes write PostgreSQL domain state and outbox rows transactionally. The API relay claims rows with `FOR UPDATE SKIP LOCKED`, routes admit-card requests to a priority queue, routes other events to the domain-event worker, and marks them published. The version registry accepts known version-1 events and rejects unknown types or versions. Publication and revision events rebuild the current result read model in the same transaction as their inbox receipt; other events acknowledge aggregate changes that were already committed by their producer. Event replay for those aggregate events is not implemented. Objection charges/refunds remain simulated; optional Razorpay, Twilio, and signed HTTPS department integrations use configured credentials. The local object-store emulator is not a production storage service.

## Decision records

- **ADR-1 (partial):** Application, payment, centre, allocation, sheet, answer-key, scoring, result-publication, and admit-card reservation changes share a transaction with their outbox events, and delivery is idempotently recorded in an inbox. Result publication/revision handlers rebuild the read model transactionally; other aggregate events do not trigger speculative side effects.
- **ADR-2:** Allocate from a sorted snapshot and atomically reserve seats. Recompute only moved candidates on centre cancellation.
- **ADR-3:** Publish an immutable revision snapshot, not mutable live marks.
- **ADR-4:** Use a read model for public result lookups so result-day traffic can survive scoring worker failure.

## Scenario status

| Scenario | Status |
|---|---|
| PostgreSQL persistence/outbox | Pass: applications, payments, centres, allocations, scan batches, attendance, objections/refunds, sheets, answer keys, normalization, immutable result snapshots, merit read model, and current card metadata persist across API restart; duplicate callbacks/events are idempotent |
| 1 duplicate callback | Pass |
| 2 deterministic allocation | Pass |
| 4 admit-card recovery | Pass locally: the live scenario SIGKILLs an admit worker while its PDF job is active, then verifies BullMQ recovers and completes the job after restart; production bulk-run capacity is not certified |
| 7 upload dedupe | Pass |
| 10 revised-key rescore | Demo pass: versioned normalization/key lineage and immutable result revisions |
| 3 cancellation | Demo pass |
| 5 photo reissue | Demo pass |
| 9 objections | Partial: simulated fee/refund records are durable and idempotent; the optional Razorpay application-payment flow is implemented, but objection gateway charging and 12,000-objection load are not tested |
| 11 crash halfway | Pass locally: the live scenario SIGKILLs the API after partial persistence of a 500-item batch, replays all items, and verifies completion without duplicates |
| 12 read-model peak | Partial: local in-memory benchmark ran 10,000 reads at 100 concurrency (~369 requests/s); 20-lakh production target is unverified |
| 13 SMS fallback | Partial: durable idempotency, rate limiting, Twilio SMS and optional WhatsApp fallback are implemented; provider acceptance and load tests remain outstanding |
| 14 corrected revision | Demo pass: revision snapshots preserve prior ranks/marks |
| 15 attendance | Demo pass: reconciled absences are recorded and excluded from scoring |
| 16 corrupt image | Partial: PNG/JPEG printed-text OCR, stored review images, corrupt detection, and manual correction are implemented; bubble-sheet OMR and production accuracy certification are absent |
| 17 event versioning | Pass for v1 registry: all current event types are registered, unknown types/versions fail explicitly, and result projection handlers are idempotent; v2 compatibility and generic event replay remain unimplemented |
| 18 merit rebuild | Demo pass: deterministic tie-breaks and rebuild from the immutable current snapshot |

## Known bugs and limitations

This is an honest assessment prototype, not a production six-service deployment. The API now uses configured accounts, signed expiring bearer tokens, role checks, candidate-record ownership, and login throttling; production account provisioning/recovery and external identity-provider integration remain incomplete. Razorpay, Twilio, and department webhook integrations require credentials and acceptance testing. Objection-specific payment integration, final provider delivery receipts, bubble-sheet OMR, OCR accuracy certification, and high-volume load certification remain outstanding. The live prototype prioritises correctness of application, payment, allocation, scanning/scoring basics, result versioning, and admit-card generation.

AI was used to generate initial service skeletons and tests. Every automated fix was compiled and verified by the test suite.
