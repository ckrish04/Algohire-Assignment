# ParikshaHub

ParikshaHub is a full-stack examination-platform prototype. It demonstrates idempotent payment callbacks, PostgreSQL persistence for applicants/payments, transactional outbox writes for those operations, deterministic accessible allocation, sheet deduplication, versioned scoring, and Redis-backed background queues. Other domain records still live in API process memory; this is not production-ready or horizontally safe.

## One-command setup

With Docker and Docker Compose installed, create the local environment file once, then start the services:

```powershell
Copy-Item .env.example .env
docker compose up --build
```

Replace the example PostgreSQL password in `.env` with a local-only password before starting. `.env` is ignored by Git.

- API: http://localhost:3000
- Web UI: http://localhost:5173
- PostgreSQL: localhost:5432
- Redis: internal to the Compose network
- Workers: independent `admit-worker`, `scoring-worker`, and `domain-event-worker` services

Without Docker:

```bash
npm install
npm run dev
```

The API serves demo data and no real personal data.

## Demo logins

The login endpoint accepts `candidate`, `controller`, `finance`, or `department` and returns a demo token.

```bash
curl -X POST http://localhost:3000/api/auth/login -H 'content-type: application/json' -d '{"role":"candidate"}'
```

## Tests

```bash
npm test
```

Tests cover duplicate payments, deterministic allocation, centre capacity, upload deduplication, score lineage, centre cancellation, and 100 random allocation sequences.

## Scenario runner

```bash
npm run scenario -- all
npm run scenario -- 1
npm run scenario -- 2
npm run scenario -- 4
npm run scenario -- 7
npm run scenario -- 10
```

Seeded scenario scripts are repeatable and run against the live Express application.

For real Redis-backed worker processing, start the Compose stack and run:

```bash
npm run scenario:queues
```

It submits admit-card and scoring jobs to Redis and checks completed worker results. Scenario 4's kill/restart behavior remains simulated by the in-process scenario runner.

To verify queued work survives an actual admit-worker stop/restart, run this while Compose is up (it stops and restarts all admit-worker replicas):

```bash
npm run scenario:worker-restart
```

To verify applicant/payment persistence, concurrent payment idempotency, outbox publishing, and inbox deduplication, run this while Compose is up:

```bash
npm run scenario:postgres
```

## Load test

```bash
npm run load -- 1000
```

## Scale a worker

Scale each worker independently:

```bash
docker compose up --build --scale admit-worker=3 --scale scoring-worker=2 --scale domain-event-worker=2
```

Queue jobs use stable job IDs, five attempts with exponential backoff, and retained completed/failed job records.

## Current limitations

Object storage and production authentication are not implemented. PostgreSQL persists applicants and payments, and the API dispatches their outbox events to a deduplicated inbox. Domain-specific event handlers are not implemented yet. Centre, allocation, sheet, score, and result records still reset when the API restarts. Do not use this prototype with real candidate data.

## Documents

- [Solution and decisions](docs/solution.md)
- [OpenAPI](docs/openapi.yaml)
- [Event catalogue](docs/events.md)
- [Operations](docs/operations.md)
