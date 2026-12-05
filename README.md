# ParikshaHub

ParikshaHub is a full-stack demonstration of an examination platform from application through result publication. The repository intentionally implements the minimum honestly: it is complete for core idempotency, allocation, sheet deduplication, scoring lineage, and scenario replay, while clearly recording later-scale features that remain design work.

## One-command setup

With Docker and Docker Compose installed:

```bash
docker compose up --build
```

- API: http://localhost:3000
- Web UI: http://localhost:5173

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

## Load test

```bash
npm run load -- 1000
```

## Scale a worker

The workers are represented by queue-backed modules in the architecture and scenario runner. In the Docker deployment, scale the API replica set; for a broker deployment:

```bash
docker compose up --build --scale api=3
```

## Documents

- [Solution and decisions](docs/solution.md)
- [OpenAPI](docs/openapi.yaml)
- [Event catalogue](docs/events.md)
- [Operations](docs/operations.md)
