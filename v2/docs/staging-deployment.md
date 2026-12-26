# Confetti v2 staging containers

This is an isolated staging recipe for the `v2/` workspace. It does not modify the root legacy Dockerfile or legacy application. It builds a NestJS API image and a Vite-built static frontend served by Nginx. Nginx proxies same-origin `/api/*` requests to the API on the private Compose network; only the frontend publishes a host port.

## Requirements and configuration

- Docker Engine with the Compose v2 plugin.
- Staging-only `CONFETTI_V2_ADMIN_TOKEN` and `CONFETTI_V2_DB_PASSWORD` values. Compose refuses to start without them. Do not use production credentials. For local staging, copy `deploy/.env.example` to `deploy/.env` and replace both placeholders with unique long random values (for example, `openssl rand -hex 32`; hex is convenient for the database password used in `DATABASE_URL`). `.env` is ignored by the v2 Docker build context.
- Optional `CONFETTI_V2_WEB_PORT` (defaults to `8080`). The browser-facing app and API health route are served on that port, at `/` and `/api/health` respectively.

Compose starts a private PostgreSQL 16 service with a named v2 staging volume, waits for `pg_isready`, then starts the API. The API connects using `DATABASE_URL`, applies the idempotent additive `database/migrations/001_v2_foundation.sql` migration at startup, and records its version in `confetti_v2.schema_migrations`. Only objects in the `confetti_v2` schema are created; no legacy table is changed. The API binds `0.0.0.0:4101` inside Compose, not on the host. Health checks gate web startup.

## Build and run

From the repository root:

```sh
cp v2/deploy/.env.example v2/deploy/.env
# Edit v2/deploy/.env and set unique staging-only API and DB secrets.
docker compose --env-file v2/deploy/.env -f v2/deploy/compose.staging.yml up --build -d
```

Open `http://localhost:8080` (or your chosen port) and check `http://localhost:8080/api/health`. The staging API defaults to PostgreSQL persistence. Payment creation stores a `pending` record; `GET /api/payments` and `GET /api/payments/:id` read the stored status.

### Sandbox-only payment simulator

The Compose staging recipe explicitly enables `CONFETTI_V2_SANDBOX_SIMULATOR=true`. An admin bearer is required to call:

```http
POST /api/payments/:id/sandbox-result
Authorization: Bearer <CONFETTI_V2_ADMIN_TOKEN>
Content-Type: application/json

{"status":"succeeded"}
```

`status` may be `succeeded` or `failed`; every v2 payment draft returns `isSimulated: true`, and the simulator only writes a chosen local state transition to the v2 database. It does not initiate or verify a payment, and it does not call M-Pesa, Paystack, Lago, or any other payment/billing provider. It is not a real payment flow or a payment-provider integration. The route returns 404 unless its explicit staging/development flag is enabled and is always disabled in production mode. The staging admin secret is required for simulation.

### Live payment updates

`GET /api/payments/events` is a server-sent event stream. It emits a named `payment` event after a draft is created or its status changes, plus a 15-second `ping` heartbeat. The browser treats each event as an invalidation signal and re-fetches `GET /api/payments`; the API stays authoritative. Five-second polling remains as a fallback if the stream is unavailable. The client also resyncs on reconnect: EventSource fires `open` on the initial connection and on every automatic reconnect, and the payments hook calls the same load/refresh path on `open` (with its existing queued-fetch behaviour, so an in-flight fetch triggers one follow-up fetch rather than overlapping requests). That reconnect resync recovers any events missed while disconnected by re-reading `GET /api/payments`; it does not add server-side replay history.

The stream is process-local and in-memory: it has no replay history and does not coordinate across API replicas. That is sufficient for the single-API staging stack, but a multi-replica deployment would need a shared broker or PostgreSQL `LISTEN`/`NOTIFY`.

## Local checks

From `v2/`:

```sh
npm run build
npm test
npm run smoke
```

The smoke runner boots compiled API and web processes on loopback using the explicit in-memory **test adapter**, not PostgreSQL. It checks creation/readback, pending → failed → succeeded, rejection of unauthenticated simulation and terminal regression, and source-level absence of provider clients. It never contacts a payment provider. Its SSE smoke coverage opens the real `GET /api/payments/events` endpoint before the succeeding sandbox transition (the stream has no replay), asserts HTTP 200 with `content-type: text/event-stream`, then reads the named `payment` event for that draft and asserts it contains the draft's payment id and `succeeded` status. The SSE socket is bounded by an abort timeout and cancelled in a `finally` block, so a missing event fails the smoke run instead of hanging it. PostgreSQL repository behavior is covered at a mocked SQL boundary. To verify real persistence in a deployment, use the isolated Compose staging database and restart the API container after creating a record; no existing or live database should be targeted by tests.

## Stop and data lifecycle

```sh
docker compose --env-file v2/deploy/.env -f v2/deploy/compose.staging.yml down
```

This leaves the named staging database volume in place. Removing it is destructive and should be an explicit staging cleanup decision; do not remove or reuse a production volume. No migration should be run against a pre-existing/live database as part of these checks.

## Staging-only limitations and no cutover

This remains a staging-only feature step, not a production deployment or cutover. The API rejects `NODE_ENV=production`; the Compose environment remains `staging`. The simulator is synthetic and its outcomes are not evidence of funds received. There is no provider verification, webhook/signature flow, production authentication/session design, TLS/ingress, rate limiting, production secret manager, or operational approval. Do not expose this stack as a production service or treat successful simulator outcomes as real payments. A separately reviewed provider integration and production-readiness/cutover plan would be required before any production use.
