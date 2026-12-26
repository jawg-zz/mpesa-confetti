# Confetti v2 staging containers

This is an isolated staging recipe for the `v2/` workspace. It does not modify the root legacy Dockerfile or legacy application. It builds a NestJS API image and a Vite-built static frontend served by Nginx. Nginx proxies same-origin `/api/*` requests to the API on the private Compose network; only the frontend publishes a host port.

## Requirements and configuration

- Docker Engine with the Compose v2 plugin.
- Staging-only `CONFETTI_V2_ADMIN_TOKEN` and `CONFETTI_V2_DB_PASSWORD` values. Compose refuses to start without them. Do not use production credentials. For local staging, copy `deploy/.env.example` to `deploy/.env` and replace both placeholders with unique long random values (for example, `openssl rand -hex 32`; hex is convenient for the database password used in `DATABASE_URL`). `.env` is ignored by the v2 Docker build context.
- Optional `CONFETTI_V2_WEB_PORT` (defaults to `8080`). The browser-facing app and API health route are served on that port, at `/` and `/api/health` respectively.

Compose starts a private PostgreSQL 16 service with a named v2 staging volume, waits for `pg_isready`, then starts the API. The API connects using `DATABASE_URL`, applies the idempotent additive `database/migrations/001_v2_foundation.sql` and `database/migrations/002_webhook_inbox.sql` migrations at startup, in order, and records both versions (`001_v2_foundation` and `002_webhook_inbox`) in `confetti_v2.schema_migrations`. Only objects in the `confetti_v2` schema are created; no legacy table is changed. The API binds `0.0.0.0:4101` inside Compose, not on the host. Health checks gate web startup.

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

### Lago webhook inbox (signature-verified, storage only)

`POST /api/webhooks/lago` is a durable, signature-verified inbox
foundation for Lago webhooks. It stores verified events in
`confetti_v2.webhook_inbox` (via `002_webhook_inbox.sql`) and does
**not** match payments, call any provider, create payments, or produce
SSE payment events. Payment processing is not implemented yet: no
code in this milestone turns a Lago webhook into a payment, invoice,
subscription, or payment-status change, and a stored webhook must not
be treated as proof of funds received.

The endpoint is enabled only when `CONFETTI_V2_LAGO_WEBHOOKS === "true"`
and `NODE_ENV !== "production"`; otherwise it returns 404. The Compose
staging recipe passes the flag and the public key through from the
environment:

- `CONFETTI_V2_LAGO_WEBHOOKS` — set to `"true"` to enable the endpoint
  (Compose default: `false`).
- `CONFETTI_V2_LAGO_PUBLIC_KEY_B64` — base64-encoded PEM public key
  used to verify Lago RS256 JWT signatures. For example, base64-encode
  the PEM text of the public key Lago publishes for the environment
  before deployment.

Requests must carry the raw JSON body (the API captures the raw body
in `apps/api/src/main.ts`; a missing raw body returns 400) and:

- `X-Lago-Signature` — the Lago JWT. Verification is RS256 over
  `base64url(header) + "." + base64url(payload)` using Node crypto; the
  `payload.data` claim is a JSON string and is parsed to obtain the
  decoded (verified) event. Optional JWT time claim checks are
  applied only when the corresponding claim is present, and only
  after the signature has verified: an `exp` in the past, an `nbf`
  in the future (60s skew), an `iat` in the future (60s skew), or any
  of those claims present but malformed returns 401; missing time
  claims do not by themselves invalidate an otherwise valid token.
  Missing, malformed, wrong-algorithm, or tampered signatures
  return 401.
- `X-Lago-Signature-Algorithm` — defaults to `jwt` when absent; any
  other (non-jwt) value is rejected with 401.
- `X-Lago-Unique-Key` — accepted for compatibility, but it is **not
  trusted for dedupe**: the header is not signed, so it must not (and
  does not) affect the stored type, payload, or unique key. A fresh
  `X-Lago-Unique-Key` on a redelivery does not create a second row.

Body-equality verification: the raw request body is parsed as JSON
and must be deeply equal (order-insensitive canonical JSON equality)
to the object decoded from the verified JWT `payload.data`. Malformed
JSON is rejected with 400, and any mismatch — including a canonical
comparison that cannot complete, such as on extremely deeply nested
JSON — is rejected with `400 {"error":"webhook-body-mismatch"}` and
nothing is stored. Only the verified JWT event is stored — never
the raw body as a substitute for it.

Canonical-payload dedupe: `webhook_type` is derived solely from the
verified event (never from the raw body or headers), and the dedupe
unique key is derived solely from a canonical stable JSON
serialization of the verified event (object keys sorted recursively;
arrays keep their order), hashed with sha256. The first delivery
returns `200 {"ok":true}`; a redelivery with the same
`(provider, unique_key)` — including one carrying key-order or
whitespace variations of the same payload, or a fresh unsigned
`X-Lago-Unique-Key` — returns `200 {"ok":true,"duplicate":true}` and
stores nothing new. Store failures return 500. Rows start
unprocessed (`processed_at` and `locked_at` are null); a later,
separately reviewed processing step would claim and process pending
rows — that step does not exist yet.

`GET /api/admin/webhook-inbox` returns inbox stats
(`{"total": <number>, "pending": <number>}`, where pending counts
rows with `processed_at IS NULL`) behind the same
`CONFETTI_V2_ADMIN_TOKEN` bearer as the other admin routes.

Privacy and retention caveat: the inbox stores the full decoded
webhook payload, which may contain customer, invoice, or billing
identifiers and other personal data. Treat the staging database as
sensitive, do not copy webhook payloads into tickets, logs, or the
browser, and do not expose the admin stats beyond operators who
already hold the admin bearer. There is currently no retention,
redaction, or deletion job: rows accumulate until an operator
explicitly reviews and purges them, so define and enforce a
staging retention window (and a secure disposal process for the
database volume) before sending anything beyond synthetic test
events to this endpoint. Do not send production Lago webhooks to
staging.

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

This remains a staging-only feature step, not a production deployment or cutover. The API rejects `NODE_ENV=production`; the Compose environment remains `staging`. The simulator is synthetic and its outcomes are not evidence of funds received. There is no provider payment verification or payment processing: the Lago webhook inbox above only verifies signatures and stores events durably, and payment processing is not implemented yet. There is also no production authentication/session design, TLS/ingress, rate limiting, production secret manager, or operational approval. Do not expose this stack as a production service or treat successful simulator outcomes as real payments. A separately reviewed provider integration and production-readiness/cutover plan would be required before any production use.
