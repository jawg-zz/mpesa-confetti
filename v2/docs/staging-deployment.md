# Confetti v2 staging containers

This is an isolated staging recipe for the `v2/` workspace. It does not modify the root legacy Dockerfile or legacy application. It builds a NestJS API image and a Vite-built static frontend served by Nginx. Nginx proxies same-origin `/api/*` requests to the API on the private Compose network; only the frontend publishes a host port.

## Requirements and configuration

- Docker Engine with the Compose v2 plugin.
- Staging-only `CONFETTI_V2_ADMIN_TOKEN` and `CONFETTI_V2_DB_PASSWORD` values. Compose refuses to start without them. Do not use production credentials. For local staging, copy `deploy/.env.example` to `deploy/.env` and replace both placeholders with unique long random values (for example, `openssl rand -hex 32`; hex is convenient for the database password used in `DATABASE_URL`). `.env` is ignored by the v2 Docker build context.
- Optional `CONFETTI_V2_WEB_PORT` (defaults to `8080`). The browser-facing app and API health route are served on that port, at `/` and `/api/health` respectively.
- Optional `CONFETTI_V2_TRUST_PROXY_HOPS` (integer `0..5`, Compose default `1`): how many trusted proxy hops to trust in `X-Forwarded-For` when deriving the rate-limit client key. Staging Nginx is the one trusted hop and the API stays unexposed (`expose` only). See the trusted-proxy note under access-attempt rate limiting below.

Compose starts a private PostgreSQL 16 service with a named v2 staging volume, waits for `pg_isready`, then starts the API. The API connects using `DATABASE_URL`, applies the idempotent additive `database/migrations/001_v2_foundation.sql`, `database/migrations/002_webhook_inbox.sql`, `database/migrations/003_shadow_payments.sql`, `database/migrations/004_shadow_promotion.sql`, `database/migrations/005_shadow_method_correction.sql`, and `database/migrations/006_access_rate_limits.sql` migrations at startup, in order, and records all six versions (`001_v2_foundation`, `002_webhook_inbox`, `003_shadow_payments`, `004_shadow_promotion`, `005_shadow_method_correction`, and `006_access_rate_limits`) in `confetti_v2.schema_migrations`. Only objects in the `confetti_v2` schema are created; no legacy table is changed. The API binds `0.0.0.0:4101` inside Compose, not on the host. Health checks gate web startup.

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
SSE payment events. A separate, admin-triggered step (below)
projects a verified event into the separate `confetti_v2.shadow_payments`
table (via `003_shadow_payments.sql`); that processing step never
creates or changes a live payment, invoice, subscription, or
payment-status change (the separate, explicitly gated admin promotion
step below is the only shadow-to-live copy), and a stored webhook
must not be treated as proof of funds received.

The endpoint is enabled when `CONFETTI_V2_LAGO_WEBHOOKS === "true"`
outside production, and in production when real payments are enabled
(`CONFETTI_V2_REAL_PAYMENTS === "true"`; production startup also
requires `validateRuntimeConfig()` to pass, see the readiness doc);
otherwise it returns 404. `POST /api/gateway/webhook` is a legacy
alias of this exact handler (same raw body, verification, errors, and
inbox enqueue). The Compose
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
unprocessed (`processed_at`, `locked_at`, and `processing_result` are
null, `attempts` is 0); pending rows are claimed and processed either
by the admin-triggered shadow processing step or by the optional
background worker described below, both of which call the same
`processPending(20)` logic. In real-payment mode
(`CONFETTI_V2_REAL_PAYMENTS=true`) the live-payment processor/worker
described in the next section claims the same inbox rows into LIVE
payments instead — run one projection mode per environment.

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

### Real Lago payment bridge (opt-in, disabled by default)

With `CONFETTI_V2_REAL_PAYMENTS === "true"` the API exposes the
legacy-compatible production payment intake, backed by the Lago
gateway client (`apps/api/src/payments/lago-gateway.client.ts`,
injectable fetch + ~10s abort timeout; the API key is bearer-only
and never logged or returned):

- `POST /api/pay` (public, rate-limited under `pay:<clientKey>` with
  429 + `Retry-After`): body `{method, amount, phone?, email?}` where
  `amount` is whole KES (integer 1..150000), M-Pesa phones accept
  `07`/`01`/`254`/`7`/`1` forms, and card payments take a validated
  email. It ensures the Lago customer (`confetti-<phone>`, or a
  hashed-email external_id for cards) and add-on
  (`LAGO_ADD_ON_CODE`, default `confetti-payment`), creates the
  invoice (fees `unit_amount_cents`), requests payment, persists a
  LIVE pending payment (`is_simulated=false`, provider reference =
  Lago invoice id), publishes it on SSE, and returns
  `{checkoutRequestID, method, paybill, accountReference,
  customerMessage, paymentUrl}`.
- `GET /api/pay/:id` (public): polls the Lago invoice; `paid`/
  `succeeded` converges the live payment to succeeded, `failed`
  records failure, anything else stays pending. Returns
  `{status: "confirmed"|"pending"|"failed", ...}`; Lago failures map
  to 502.
- `GET /api/config` (public): `{merchant, paybill, realPayments,
  sandbox}` from `MERCHANT_NAME` (default `Spidmax`) and
  `MPESA_SHORTCODE` (default `615395`). No secrets.
- Browser UI live mode: the app fetches `/api/config` and, when
  `realPayments` is true, the Dashboard and Counter screen show and
  celebrate only live (`isSimulated: false`) payments under a Live
  label (no sandbox/simulated wording, no Counter preview sample);
  when false they keep the existing simulated-only sandbox behavior
  and labels. The public `/pay` page (not behind the read-access
  gate) fetches `/api/config` itself: with real payments off it shows
  "Real payments are not enabled on this deployment" and disables its
  form; with them on it posts to `POST /api/pay`, links out to the
  card checkout URL when one is returned, and polls `GET /api/pay/:id`
  until the payment confirms, fails, or times out.
- Verified Lago webhook events (either webhook route above) are
  claimed by the live-payment processor into LIVE payments
  (`is_simulated=false`) — never shadow rows — idempotently by
  provider reference, publishing SSE once per created/changed
  payment. The worker polls every `CONFETTI_V2_LIVE_POLL_MS`
  (default 2000) and only starts when real payments are enabled and
  storage is not the memory adapter.
- A reconcile worker runs every `CONFETTI_V2_LIVE_RECONCILE_MS`
  (default 300000, minimum 30000), lists Lago invoices, and upserts
  missing succeeded KES invoices as live payments. It shares the
  same start gate and stops on shutdown.
- `POST /api/payments` is unchanged: it remains the simulated
  admin/sandbox draft path. In a real-payment deployment its rows
  are still simulated and must not be presented as real payments.

Environment (Compose staging passes these through, real payments
default **off**): `CONFETTI_V2_REAL_PAYMENTS` (default `false`),
`LAGO_URL` (default `https://api-pay.spidmax.win`; a trailing `/api`
is stripped), `LAGO_API_KEY` (default blank), `LAGO_ADD_ON_CODE`
(default `confetti-payment`), `MPESA_SHORTCODE` (default `615395`),
`MERCHANT_NAME` (default `Spidmax`), `CONFETTI_V2_LIVE_POLL_MS`
(default `2000`), `CONFETTI_V2_LIVE_RECONCILE_MS` (default
`300000`). Staging may enable real payments only against a fake or
staging gateway — tests and smoke never call a real Lago endpoint.
In production (`NODE_ENV=production`) startup requires all of this
plus the `validateRuntimeConfig()` gates (Postgres `DATABASE_URL`
without staging/localhost, admin token ≥32 chars, read token ≥24
chars and distinct, explicit `CONFETTI_V2_TRUST_PROXY_HOPS`, https
`LAGO_URL`, plausible `CONFETTI_V2_LAGO_PUBLIC_KEY_B64`, and the
sandbox/shadow/promotion flags off); staging-only features stay
refused in production. `GET /api/health` reports
`{status, mode, realPayments, rateLimiter, trustProxyHops}`.

### Lago shadow payments (admin-triggered or background worker, separate table)

Verified inbox events can be projected into a separate shadow table —
`confetti_v2.shadow_payments` (via `003_shadow_payments.sql`, which
also adds `attempts`, `last_error`, and `processing_result` columns to
`confetti_v2.webhook_inbox`) — without touching live payments.
Processing alone never writes a shadow row to `confetti_v2.payments`.
Shadow rows themselves are not live payments: they are never returned
by `GET /api/payments` as shadow rows and never emitted on the SSE
payment feed, and they are never exposed publicly. The separate
flag-gated promotion step below can copy a validated shadow row into
the live payments table through an explicit admin call; until then
shadow rows are an operator-only reconciliation aid, still not proof
of funds received.

Processing is explicit by default: an operator calls the admin
endpoint below. An optional background worker (enabled only when both
shadow flags below are `"true"`) can poll and run the same processing
automatically; it does not replace the manual admin endpoint, which
remains available.

```http
POST /api/admin/shadow-payments/process
Authorization: Bearer <CONFETTI_V2_ADMIN_TOKEN>
```

Both shadow endpoints require the same `CONFETTI_V2_ADMIN_TOKEN`
bearer as the other admin routes (a missing/invalid bearer returns
401), and both return 404 unless
`CONFETTI_V2_LAGO_SHADOW_PROCESSING === "true"` and
`NODE_ENV !== "production"`. The process endpoint processes up to 20 pending inbox rows
and returns counts as
`{"claimed": <n>, "stored": <n>, "duplicates": <n>, "ignored": <n>, "errors": <n>}`.
The Compose staging recipe passes the flag through from the
environment (`CONFETTI_V2_LAGO_SHADOW_PROCESSING`, Compose default
`false`); set it to `"true"` in the staging environment to enable
both shadow endpoints. This flag is separate from `CONFETTI_V2_LAGO_WEBHOOKS`,
which only enables event ingestion.

#### Optional background shadow worker

`ShadowProcessingWorker` (`apps/api/src/payments/shadow-processing.worker.ts`)
is an opt-in background poller wired into the API module with the same
`ShadowPaymentsService` instance (built from the same webhook-inbox and
shadow-payment repositories) that backs the admin endpoints. There is no
new public endpoint for it. It starts **only** when both flags are
`"true"` and `NODE_ENV !== "production"`:

- `CONFETTI_V2_LAGO_SHADOW_PROCESSING === "true"`, and
- `CONFETTI_V2_LAGO_SHADOW_WORKER === "true"`, and
- `NODE_ENV !== "production"`.

Both flags are required: `CONFETTI_V2_LAGO_SHADOW_PROCESSING` also gates
the admin shadow endpoints, and `CONFETTI_V2_LAGO_SHADOW_WORKER`
additionally opts into polling, but setting only the worker flag (with
processing off or unset) does not start the worker, and the worker does
not change those endpoints' gating. Otherwise bootstrap is a no-op and
pending rows are processed only when an operator calls the manual admin
endpoint. The Compose staging recipe passes both flags through with safe
defaults — `CONFETTI_V2_LAGO_SHADOW_PROCESSING` (default `false`) and
`CONFETTI_V2_LAGO_SHADOW_WORKER` (default `false`) — plus
`CONFETTI_V2_LAGO_SHADOW_POLL_MS` (default `2000`), so the worker is off
unless both flags are explicitly enabled in the staging environment.

When enabled, the worker runs one tick immediately at bootstrap and then
ticks on a `setInterval` timer (`unref()`ed, so the timer alone does not
keep the process alive). The poll interval is read from
`CONFETTI_V2_LAGO_SHADOW_POLL_MS`, defaults to `2000` ms when unset or
invalid, and is clamped to `500..60000` ms. Each tick calls
`ShadowPaymentsService.processPending(20)` — the same processing used by
`POST /api/admin/shadow-payments/process` — so per-row claiming, mapping,
retry/`attempts`, and idempotency behavior are identical, and shadow rows
and processing still creates no live payment and emits no SSE event
(it does not promote).

Overlap protection: a tick never runs concurrently with another tick. A
boolean guard plus a tracked in-flight promise mean interval (or direct)
ticks arriving while a tick is running do not start a second
`processPending` call; they observe the in-flight tick instead. Errors
inside a tick are caught and logged (with the error stack when available)
and never crash the process, so a later tick can retry pending rows
subject to the existing attempts logic.

Shutdown: `apps/api/src/main.ts` calls `app.enableShutdownHooks()`
before `listen()`, so container SIGTERM/SIGINT now invoke Nest lifecycle
hooks instead of terminating without cleanup. Module destroy
(`onModuleDestroy`) clears the interval timer first, so no new ticks
start, and then awaits any in-flight tick before completing. The manual
admin endpoint remains available throughout:
`POST /api/admin/shadow-payments/process` (admin bearer,
`CONFETTI_V2_LAGO_SHADOW_PROCESSING === "true"`, non-production) still
processes up to 20 pending rows on demand whether the worker is enabled
or not.


Per claimed row, the processor claims pending rows with
`FOR UPDATE SKIP LOCKED` (a lock older than 1 minute is treated as
stale and reclaimable, and each claim increments `attempts`), runs a
pure mapper, inserts any shadow candidate, and marks the inbox row
processed (`processed_at = now()`, `processing_result` set to
`mapped` or `ignored`, with `last_error` recording the ignore
reason). A failure on one row (e.g. a transient shadow insert
failure) is counted as an error and recorded via the inbox
repository's `markFailed` handling: the row stays unprocessed with
`locked_at` cleared and `last_error` set so a later run can retry
it, and only on attempt >= 5 (`attempts` is incremented on each
claim) is it marked processed with `processing_result = 'error'`
and `last_error` set. A failure never aborts the batch.

The mapper is deliberately strict and never guesses:

- The invoice is taken from `event.invoice` or
  `event.payment.payable`; a missing/non-object invoice is ignored.
- `payment_status` must be present and, case-insensitively, be
  `succeeded` or `paid`; anything else (e.g. `pending`, `failed`) is
  ignored.
- The provider reference is `invoice.lago_id` or `invoice.id`,
  trimmed, and must be a non-empty string after trimming.
- `total_amount_cents` must be an integer in
  `100..100000000` and is mapped directly to `amount_minor`.
- Currency must be explicitly `KES` (case-insensitive, trimmed; it
  is stored as `KES`). A missing currency is ignored as
  `missing-currency` rather than defaulting to `KES`; any other
  currency is ignored as unsupported.
- The payer label comes from `invoice.customer.name` or
  `event.customer.name` when a non-empty string, else null;
  `organization_id` and the event type (`webhook_type`/`webhookType`)
  are stored when strings, else null.
- `method` is null unless a clear string payment method is present;
  it is never inferred from the event type or amounts.

Idempotency is enforced at both layers: inbox dedupe (canonical
payload key, above) stops a redelivered event from being stored
twice, and `UNIQUE(provider, provider_reference)` on
`confetti_v2.shadow_payments` — written with
`ON CONFLICT (provider, provider_reference) DO NOTHING` — stops a
second projection of the same Lago invoice from creating a duplicate
shadow row (it is counted as a duplicate instead). Re-running the
process endpoint after a successful run therefore claims zero rows
and changes nothing.

`GET /api/admin/shadow-payments` returns
`{"total": <number>, "rows": [<most recent 20>]}` behind the admin
bearer, gated by the same
`CONFETTI_V2_LAGO_SHADOW_PROCESSING === "true"` and non-production
check as the process endpoint (404 when disabled). Each row exposes only allowlisted safe fields (`id`,
`provider`, `providerReference`, `status`, `method`, `amountMinor`,
`currency`, `payerLabel`, `organizationId`, `eventType`,
`sourceWebhookId`, `createdAt`, `promotedAt`, `promotedPaymentId`, `methodCorrectedAt`, `methodCorrectedFrom`, `methodCorrectionNote`) — never the raw webhook payload. `promotedAt`/`promotedPaymentId` are null until the row is promoted (see below); `004_shadow_promotion.sql` adds the underlying `promoted_at`/`promoted_payment_id` columns plus an index on `promoted_at`. The correction fields are null until an unpromoted row's method is corrected (see below); `005_shadow_method_correction.sql` adds the underlying `method_corrected_at`/`method_corrected_from`/`method_correction_note` columns.

Privacy caveat: shadow rows copy a small subset of the webhook
payload (payer label, organization and invoice identifiers, amount)
into a second table. Treat `confetti_v2.shadow_payments` like the
inbox: staging-only, admin-only access, no payloads in tickets, logs,
or the browser, no retention/redaction job yet, and no production
Lago webhooks to staging.

#### Shadow reconciliation and flag-gated promotion

`004_shadow_promotion.sql` adds `promoted_at timestamptz` and
`promoted_payment_id uuid REFERENCES confetti_v2.payments(id) ON
DELETE SET NULL` to `confetti_v2.shadow_payments`, plus an index on
`promoted_at`. These columns record when (and into which live payment)
a shadow row was promoted; both are null until promotion.

Two admin endpoints expose reconciliation and promotion. Both
require the same `CONFETTI_V2_ADMIN_TOKEN` bearer (401 when
missing/invalid) and return 404 in production or when their flag is
not `"true"`:

```http
GET  /api/admin/shadow-payments/reconciliation
POST /api/admin/shadow-payments/:id/promote
```

- Reconciliation is gated by
  `CONFETTI_V2_LAGO_SHADOW_PROCESSING === "true"` (the same flag as
  shadow list/process) and `NODE_ENV !== "production"`.
- Promotion is gated by the separate
  `CONFETTI_V2_LAGO_PROMOTION === "true"` and
  `NODE_ENV !== "production"`. The Compose staging recipe passes it
  through with a safe default off
  (`CONFETTI_V2_LAGO_PROMOTION: ${CONFETTI_V2_LAGO_PROMOTION:-false}`),
  so promotion is **disabled by default** even in a staging
  environment where shadow processing is enabled; the two flags must
  be enabled independently.

Reconciliation (`ShadowPromotionService.reconcile()`) reads up to
1000 shadow rows and returns top-level counts
(`total`, `promoted`, `blocked`, `matched`, `conflict`,
`promotable`) plus a safe per-row list (`shadowId`,
`providerReference`, `category`, `reason`, `method`, `amountMinor`,
`currency`, `paymentId`, `promotedAt`, `promotedPaymentId` — never a
raw webhook payload). Each row is classified in this order:

Marker validation comes first: a promoted marker alone is never
trusted. Deleting a live payment sets `promoted_payment_id` to null
(`ON DELETE SET NULL`) while leaving `promoted_at` behind, and a
marker can otherwise go stale or point at the wrong payment. A row
counts as `promoted` only when the shadow is valid, the marked live
payment (`payments.get(promotedPaymentId)`) and the live payment found
by `providerReference` both exist, are the same payment, and exactly
match the shadow (see the exact-match criteria under `matched`).
Otherwise a stale/orphaned marker (linked payment missing, or a
`promotedAt`-only marker) is ignored for classification and the row
is classified from the live lookup by `providerReference`; a marker
that still points to a different or differing live payment is a
`conflict`.

- `promoted` — valid, and the verified marker link above holds
  (`paymentId` is the marked live payment's id).
- `blocked` — the method is missing or (after trimming/lower-casing)
  is not `mpesa`/`card`, or another field is invalid (missing
  provider reference, status other than `succeeded`, a non-integer
  or out-of-range `amountMinor` (`100..100000000`), or a currency
  other than `KES`), regardless of any promoted marker. The `reason`
  names the failing check (e.g. `missing-method`, `invalid-method`,
  `invalid-amount`).
- `matched` — valid (with no verified promoted link), and a live
  payment already exists for the `providerReference` that matches on
  status `succeeded`, `amountMinor`, currency `KES`, method,
  `isSimulated === false`, and `payerLabel` equality (null-normalized:
  null/undefined on either side compares equal only to null).
- `conflict` — valid, but a live payment for that
  `providerReference` differs in any of those fields (including
  `isSimulated === true` or a different `payerLabel`), or the marker
  points to a different/differing live payment.
- `promotable` — valid and no live payment exists for that
  `providerReference` (including when a stale/orphaned marker's
  linked payment was deleted, so promotion will re-create it).

Promotion (`POST /api/admin/shadow-payments/:id/promote`, HTTP 200 on
success, returning `{shadowId, paymentId, providerReference}`):

- a missing shadow id returns 404;
- a blocked shadow (missing/invalid method or invalid fields) or a
  conflicting live payment returns 409
  (`shadow-promotion-blocked` / `shadow-promotion-conflict`);
- the shadow is validated before any promoted marker is trusted;
  an already promoted shadow returns its existing promotion only
  after verification: the marked live payment
  (`payments.get(promotedPaymentId)`) and the live payment by
  `providerReference` must both exist, be the same payment, and
  exactly match the shadow (including `isSimulated === false` and
  null-normalized `payerLabel` equality). If the linked live payment
  is missing (deleted, or a `promotedAt`-only marker left by
  `ON DELETE SET NULL`), promotion falls through to adopt an existing
  exactly matching live payment by reference or to re-insert the
  payment, repairing the stale marker either way. If the marker
  points to a different or differing live payment, promotion returns
  409 instead. A successful promotion never returns a null
  `paymentId`;
- an exactly matched live payment (same criteria as `matched`
  above) marks the shadow promoted against that payment and returns
  it, without creating a duplicate live payment;
- otherwise it inserts a new live payment and then marks the shadow
  promoted. The live payment is written with status `succeeded`,
  the normalized `mpesa`/`card` method, the shadow `amountMinor`,
  currency `KES`, the shadow `payerLabel`,
  `is_simulated = false`, and
  `provider_reference = <shadow providerReference>`. The insert uses
  `ON CONFLICT (provider_reference) WHERE provider_reference IS NOT
  NULL DO NOTHING` and then fetches the existing row, and the
  returned payment is re-checked against the shadow before marking:
  if a concurrent promotion inserted a differing payment first, the
  call returns 409 instead of marking the shadow. Marking sets
  `promoted_at = now()` and `promoted_payment_id` (via
  `markPromoted(id, paymentId, expectedMethod)` in both repositories,
  guarded by `WHERE id = $1 AND method = $3` with `$3` the validated
  normalized method `promote()` passes in, so stale markers can still
  be repaired to a recreated/adopted payment). The updated row
  returned by `markPromoted` is verified: a null return (the row is
  missing, or its method was corrected concurrently after validation
  and this stale snapshot no longer matches) or a returned
  `promotedPaymentId` that is not the expected payment id is a 409
  (`shadow-promotion-conflict`), never a reported success. On the
  insert path that conflict can surface after the live payment was
  already inserted, but it is still a 409, never a false 200.

Idempotency is therefore enforced at every layer: the unique partial
index on `payments.provider_reference`, the
`ON CONFLICT ... DO NOTHING` insert-and-fetch in `insertPromoted`,
the verified `promoted_at`/`promoted_payment_id` link on the shadow
row, and the verified already-promoted/exact-match short-circuits in
`promote()` (unverified markers fall through or conflict as above,
and never produce a 200 with a null `paymentId`).
Re-promoting the same shadow returns the same `paymentId` and
creates no second live payment. Promotion never infers a method: a
shadow row whose method was never present (the mapper leaves it
null) stays `blocked` until an operator resolves it out of band;
promotion does not guess.

#### Shadow method correction (flag-gated, admin-only)

`005_shadow_method_correction.sql` adds `method_corrected_at timestamptz`,
`method_corrected_from text`, and `method_correction_note text` to
`confetti_v2.shadow_payments`. These audit fields record when an
unpromoted shadow row's method was corrected, the previous method
(null when it had none), and the operator's optional note (null when
omitted); they are exposed on the admin shadow summary as
`methodCorrectedAt`, `methodCorrectedFrom`, and `methodCorrectionNote`.
This is a **latest-correction-only** audit model: each correction
overwrites all three fields, so `methodCorrectedFrom` is the method
immediately before the most recent correction (not the original
method), and earlier corrections' times/notes are lost -- there is
no correction history table or append-only audit log. There is
also **no per-actor identity**: no corrected-by/actor field is
recorded, because every admin endpoint shares the single
`CONFETTI_V2_ADMIN_TOKEN` bearer, which cannot attribute a
correction to an individual operator (the free-text note is not an
identity). Per-actor audit would require real operator identity
first.

One admin endpoint corrects a shadow method:

```http
PATCH /api/admin/shadow-payments/:id/method
Authorization: Bearer <CONFETTI_V2_ADMIN_TOKEN>
Content-Type: application/json

{"method": "card", "note": "operator verified card"}
```

- It requires the same `CONFETTI_V2_ADMIN_TOKEN` bearer as the other
  admin endpoints (401 when missing/invalid) and returns 404
  (`shadow-method-correction-disabled`) unless
  `CONFETTI_V2_LAGO_SHADOW_CORRECTION === "true"` and
  `NODE_ENV !== "production"`. The Compose staging recipe passes the
  flag through with a safe default off
  (`CONFETTI_V2_LAGO_SHADOW_CORRECTION: ${CONFETTI_V2_LAGO_SHADOW_CORRECTION:-false}`),
  so correction is **disabled by default**; it is independent of the
  shadow-processing and promotion flags and must be enabled
  separately.
- The only allowed methods are `mpesa` and `card`, after trimming and
  lower-casing; any other value returns 400. The optional `note` is
  trimmed and must be at most 500 characters (otherwise 400); an
  omitted or blank note is stored as null.
- A missing shadow id returns 404. An already promoted row (either
  `promoted_at` or `promoted_payment_id` set) refuses correction with
  409 (`shadow-promotion-conflict`); the repository update is guarded
  by `WHERE id = $1 AND promoted_at IS NULL AND promoted_payment_id IS NULL`
  with parameterized values. Correction also refuses with 409
  (`live-payment-exists`) when a live payment already exists for the
  shadow's `providerReference` -- checked via
  `payments.findByProviderReference(...)` inside the service before
  the guarded repository update -- so a matched (or conflicting)
  unpromoted row cannot be corrected into conflict with its live
  payment.
- On success it sets the new `method`, `method_corrected_at = now()`,
  `method_corrected_from` to the previous method, and
  `method_correction_note` to the note, plus `updated_at = now()`, and
  returns the updated shadow summary (HTTP 200).
- Correction **never promotes** anything: it creates no live payment,
  sets no promoted marker, and emits no SSE event. It also never
  changes `amountMinor`, status, provider reference, or currency. A
  corrected row merely becomes eligible for the separate, explicitly
  flag-gated promotion endpoint; correcting a blocked row can move it
  from `blocked` to `promotable` in reconciliation without promoting it.

Visibility caveats: because a promoted payment is written with
`is_simulated = false`, it **does** appear in `GET /api/payments`
(and `GET /api/payments/:id`) as a succeeded payment. Its
`payerLabel` — copied from the shadow row (the Lago customer name) —
therefore becomes publicly readable via `GET /api/payments` as part
of the live payment summary; promotion publishes that label, which
operators must keep in mind before promoting a row. The browser UI
is mode-dependent (`apps/web/src/ui.tsx`): in sandbox mode it keeps
only rows with `isSimulated === true`, so a promoted payment is
filtered out of the UI lists/counters and does not trigger the
simulated-success notice; in live mode (`realPayments: true` from
`/api/config`) it instead keeps only `isSimulated === false` rows
and labels them Live, so promoted payments do appear there. Promotion also emits **no SSE
event**: `ShadowPromotionService` depends only on the shadow and
payment repositories (never on `PaymentEvents`), so subscribers are
not notified when a shadow is promoted; the row is simply there on
the next `GET /api/payments` read. Promotion is still a staging-only
operator action on already-verified, already-mapped shadow fields —
it does not re-verify funds with any provider and must not be
treated as proof of funds received.

### Optional shared read-access gate and SSE cap

The payments API has an optional, shared read-access gate. It is
**off by default**: when `CONFETTI_V2_READ_TOKEN` is unset or empty,
payment routes behave exactly as before. The Compose staging recipe
passes the variables through (`CONFETTI_V2_READ_TOKEN` default empty,
`CONFETTI_V2_SSE_MAX_CLIENTS` default `64`), so set a long random
`CONFETTI_V2_READ_TOKEN` in the environment to turn the gate on.

Token requirements (enforced at startup): leaving
`CONFETTI_V2_READ_TOKEN` unset or empty keeps the gate off (open
access). When it is set to a non-empty value, it must be at least
24 characters after trimming and must differ from
`CONFETTI_V2_ADMIN_TOKEN` — use independent random values for each
(for example `openssl rand -hex 32` for each, generated separately).
An invalid read token (too short, or equal to the admin token) makes
startup fail with an error naming `CONFETTI_V2_READ_TOKEN` before the
API listens; it does not silently fall back to open access.

When a read token is configured, `ReadAccessGuard` protects **only**
`PaymentsController` — every `GET`/`POST` payments route, including
`GET /api/payments/events` (SSE) and, in addition to its admin bearer,
`POST /api/payments/:id/sandbox-result`. A request must present the
exact token (compared timing-safely) as one of:

- `Authorization: Bearer <token>`, or
- `X-Read-Token: <token>`, or
- the `confetti_read` cookie (see below).

Missing or invalid credentials return
`401 {"error":"read-access-required"}` — unless the failed-attempt
limiter below denies the attempt, in which case they return the same
`429` body and `Retry-After` header as `POST /api/access`. Valid
credentials are checked before any limiter slot is consumed, so a
valid token is never blocked by prior failed attempts and never
consumes a slot.

The gate deliberately does **not** apply to `GET /api/health`, the
access endpoints below, `/api/admin/*` (those keep their separate
`CONFETTI_V2_ADMIN_TOKEN` bearer), `POST /api/payments` drafts'
existing routes, `POST /api/pay`, `GET /api/pay/:id`,
`GET /api/config` (public real-payment intake/config above), or
`POST /api/webhooks/lago` / `POST /api/gateway/webhook`
(those keep their separate Lago signature verification). The read
token is therefore not an admin credential and must not be treated
as a substitute for either of those separate checks.

Access-attempt rate limiting:

- When a read token is configured, both `POST /api/access` and failed
  `ReadAccessGuard` attempts on the payments routes are rate limited
  per client key: at most 10 attempts in a 5-minute window. In staging
  this is a shared PostgreSQL-backed limiter (see below), not
  per-process memory: the async `SharedAccessLimiter` is the
  `PostgresAccessAttemptLimiter` backed by the `pg` Pool whenever
  `CONFETTI_V2_STORAGE` is not `memory` (PostgreSQL persistence is
  mandatory in staging, via `DATABASE_URL`), and the in-memory wrapper
  — delegating to the unchanged synchronous `AccessAttemptLimiter` —
  only when the explicit local memory adapter (`storage=memory`,
  used by unit tests and smoke) is selected. Guard failures are recorded under the separate
  key `read:<clientKey>`, so direct token guessing against
  `GET`/`POST /api/payments*` (including the SSE route) cannot bypass
  the limiter by avoiding `/api/access`, and the two keyspaces do
  not consume each other's slots. The client key is derived under an
  explicit trusted-proxy configuration, `CONFETTI_V2_TRUST_PROXY_HOPS`
  (integer `0..5`, default `1`; malformed values fail API startup, and
  production must set it explicitly): with hops `N > 0` it is the
  N-th non-empty `X-Forwarded-For` entry from the **end** of the
  combined chain — with the default `1` that is the **last** entry, the
  hop appended by the trusted Nginx proxy
  (`$proxy_add_x_forwarded_for`) — falling back to `request.ip` and
  then the socket remote address when the chain has fewer entries
  than `N` (no guessing). With hops `0`, `X-Forwarded-For` is ignored
  completely and `request.ip`/socket is always used; that is the only
  safe setting for a directly exposed API. Earlier
  `X-Forwarded-For` entries are client-controlled and must not be
  trusted beyond the configured hops. When no read token is
  configured the limiter is skipped entirely (open access, unchanged).
- Once a client exceeds the window, further `POST /api/access`
  attempts and further unauthenticated payments-route attempts
  return `429 {"error":"access-rate-limited","message":"Too many access attempts. Try again later."}`
  with a `Retry-After` header (seconds until the stored window
  expires, at least 1). Blocked attempts are not recorded, so they do
  not extend the window and do not evict other tracked keys.
  `DELETE /api/access` is not rate limited.
- Bounded tracked keys: the shared limiter tracks at most 10,000
  client keys by default (a hard cap in the `access_rate_limits`
  table). Expired rows are deleted opportunistically (`DELETE ...
  WHERE window_expires_at <= now()`), and rows beyond the cap are
  deleted oldest-first (newest-first by `window_start`, then
  `client_key`, skipping the newest 10,000 via `OFFSET`). Pruning runs on allowed attempts that start a
  new/reset window and periodically thereafter; blocked attempts
  never trigger pruning/eviction. Stale rows therefore cannot grow
  the table unboundedly, and any remaining stale row expires within
  its window: the next attempt for that key after expiry resets it.
- The frontend `AccessGate` shows `Too many attempts. Try again
  shortly.` for a 429 response, distinct from the `Invalid access code`
  message shown for an invalid (401) code.
- Shared PostgreSQL limiter (multi-replica safe): migration
  `006_access_rate_limits.sql` idempotently creates
  `confetti_v2.access_rate_limits` (`client_key` text primary key —
  including the guard's `read:<clientKey>` scope prefix — plus
  `window_start`, `window_expires_at`, and `attempts`). Each attempt
  is one atomic, parameterized upsert (`INSERT ... ON CONFLICT
  (client_key) DO UPDATE ... WHERE window_expires_at <= now() OR
  attempts < $max`): a new key inserts at 1, an expired window resets
  to 1 with a fresh expiry, and a live window below the maximum
  increments. Once `attempts >=` the maximum, the `WHERE` clause
  prevents the update entirely, so a blocked attempt neither
  increments the count nor extends the expiry (the empty `RETURNING`
  is the blocked signal; `Retry-After` is then derived read-only from
  the stored expiry versus database `now()`, at least 1 second,
  within the same `tryAcquire` call, while the allowed path needs no
  extra round trip for it). There is no SELECT-then-write race, so
  concurrent calls are safe, and all window arithmetic uses the
  database clock (`now()`), making replica clock skew irrelevant.
  Counters are shared by all replicas and persist across API restarts
  until their window expires/is pruned — each replica no longer gets
  its own 10 attempts. `GET /api/health` exposes the active backend
  as `rateLimiter: "postgres" | "memory"` and the resolved
  `trustProxyHops` number for live verification
  (staging/PostgreSQL shows `"postgres"`; the explicit local memory
  adapter shows `"memory"`; staging Compose defaults
  `trustProxyHops` to `1`). This shared DB limiter does **not**
  replace trusted-proxy / real-IP handling: production still needs a
  trusted-proxy / real-IP setup where the API is reachable only
  through a trusted proxy that strips any client-supplied
  `X-Forwarded-For` and appends the real client address (as the
  staging Nginx `$proxy_add_x_forwarded_for` does), and only the
  configured trusted hops from the end of the chain are trusted as
  the client key. Production additionally needs TLS at the ingress
  with the API reachable only from that ingress, hops set explicitly,
  and `0` (no `X-Forwarded-For` trust) if the API is ever directly
  exposed. If a client can
  reach the API directly it can forge the whole header, so direct
  access must be prevented (network isolation / proxy-only ingress)
  and upstream proxies must not pass through a client-supplied
  `X-Forwarded-For` untouched.

Review caveats for the limiter above:

- Window semantics: the PostgreSQL limiter uses a fixed window — the
  first attempt starts a 5-minute window, blocked attempts do not
  extend it, and the maximum is 10 attempts per window, so a burst
  can straddle a window boundary. The in-memory test adapter keeps
  its existing sliding window, so memory-mode tests differ slightly
  at window boundaries.
- Cap/prune accuracy: the 10,000-key cap and expired-row sweep above
  are best-effort/opportunistic (fire-and-forget, throttled, never in
  the request path, errors swallowed), not a strict invariant under
  concurrent inserts. The table stays bounded in practice because
  stale rows expire with the window and are swept.
- Failure behaviour: if the limiter database query fails, `POST
  /api/access` fails closed with 500 and invalid-token payment reads
  fail closed too, while requests with valid read credentials are
  unaffected because valid credentials are checked before the limiter.
- Concurrent first-boot migration runs share the pre-existing
  001-005 idempotent-migration race pattern.

Unlocking / cookie session behaviour:

- `POST /api/access` accepts JSON `{"token":"<access code>"}`. If no
  read token is configured it returns
  `{"required":false,"unlocked":true}`. If the token is valid it sets
  the `confetti_read` cookie and returns
  `{"required":true,"unlocked":true}`; an invalid token returns `401`,
  a missing/malformed body or non-string `token` returns `400`, and a
  client that exceeds the access-attempt rate limit (see above)
  returns `429` instead of reaching the token check.
- `DELETE /api/access` clears the cookie (`Max-Age=0`) and returns
  `{"unlocked":false}`.
- The cookie value is the URL-encoded token with `HttpOnly`,
  `SameSite=Strict`, `Path=/`, and `Max-Age=604800` (7 days), plus
  `Secure` unless `NODE_ENV=development`. This is a shared-token
  cookie, not a per-user session: anyone who knows the code gets the
  same read access, the cookie itself contains the credential (keep
  it secret, and rotate it by changing `CONFETTI_V2_READ_TOKEN` and
  restarting the API), and there is no per-user revocation.
- `Secure` means a browser will only send the cookie over HTTPS in
  staging/production, so serve the staging site behind TLS (for
  example a terminating reverse proxy/ingress) when the gate is on;
  over plain HTTP the unlock will not persist. `NODE_ENV=development`
  is the local exception where `Secure` is omitted.

Frontend gate: when `GET /api/payments` returns HTTP 401, the
payments hook (`usePayments`) sets a distinct `locked` state instead
of the generic offline error, and both Dashboard and Counter show
the centered `AccessGate` card (access-code password input, submit
button, loading, `Invalid access code` (401), and
`Too many attempts. Try again shortly.` (429 rate-limited) error
states). Submitting POSTs `/api/access`; on success the page reloads
so the new cookie
and a fresh `EventSource` start cleanly. When no read token is
configured the API never returns that 401, so the gate is never
shown.

SSE cap: `PaymentEvents` reads `CONFETTI_V2_SSE_MAX_CLIENTS`
(default `64`, clamped to `1..1000`). `GET /api/payments/events`
reserves a slot synchronously when the stream is created; when the
cap is full it throws `503 {"error":"sse-capacity"}`. Slots are
released on disconnect/unsubscribe, stream completion/error, and
module shutdown, so short-lived clients do not leak capacity. The
existing publish and 15-second heartbeat behaviour is unchanged.

### Live payment updates

`GET /api/payments/events` is a server-sent event stream. It emits a named `payment` event after a draft is created or its status changes, plus a 15-second `ping` heartbeat. The browser treats each event as an invalidation signal and re-fetches `GET /api/payments`; the API stays authoritative. Five-second polling remains as a fallback if the stream is unavailable. The client also resyncs on reconnect: EventSource fires `open` on the initial connection and on every automatic reconnect, and the payments hook calls the same load/refresh path on `open` (with its existing queued-fetch behaviour, so an in-flight fetch triggers one follow-up fetch rather than overlapping requests). That reconnect resync recovers any events missed while disconnected by re-reading `GET /api/payments`; it does not add server-side replay history.
Streams are also subject to the `CONFETTI_V2_SSE_MAX_CLIENTS` cap described above (`503 {"error":"sse-capacity"}` when full) and, when a read token is configured, to the shared read-access gate.

The stream is process-local and in-memory: it has no replay history and does not coordinate across API replicas. That is sufficient for the single-API staging stack, but a multi-replica deployment would need a shared broker or PostgreSQL `LISTEN`/`NOTIFY`.

## Local checks

From `v2/`:

```sh
npm run build
npm test
npm run smoke
```

The smoke runner boots compiled API and web processes on loopback using the explicit in-memory **test adapter**, not PostgreSQL. It checks creation/readback, pending → failed → succeeded, rejection of unauthenticated simulation and terminal regression, and source-level absence of provider clients. It never contacts a payment provider. Its SSE smoke coverage opens the real `GET /api/payments/events` endpoint before the succeeding sandbox transition (the stream has no replay), asserts HTTP 200 with `content-type: text/event-stream`, then reads the named `payment` event for that draft and asserts it contains the draft's payment id and `succeeded` status. Its Lago shadow coverage posts two signed successful invoice events in addition to the earlier inbox events (the first with no payment method, the second with `invoice.payment_method="mpesa"` and currency KES), calls the admin process endpoint and asserts the counts, the drained inbox stats (`pending: 0`), and both shadow rows' `providerReference`/`amountMinor`/`status`/`payerLabel`/`organizationId`/`eventType`/`method`, then re-runs processing and asserts zero claimed rows and no duplicate shadow payment. Its promotion coverage (the smoke API sets `CONFETTI_V2_LAGO_PROMOTION=true` alongside the shadow processing flag) asserts reconciliation counts `blocked: 1, promotable: 1` (plus zero promoted/matched/conflict), a 409 promoting the blocked row, a 404 promoting a missing row, a 200 promoting the mpesa row into exactly one succeeded `isSimulated=false` live payment in `GET /api/payments` linked via the shadow row's `promotedPaymentId`, and an idempotent second promotion returning the same payment with no additional live row. Its method-correction coverage (the smoke API also sets `CONFETTI_V2_LAGO_SHADOW_CORRECTION=true`) PATCHes the blocked method-less row to `card` with a note, asserts 200 with `methodCorrectedAt`/`methodCorrectedFrom`/`methodCorrectionNote`, asserts reconciliation then classifies it as `promotable`, and asserts no live payment was created and the row remains unpromoted (smoke does not promote it). The smoke API explicitly sets `CONFETTI_V2_LAGO_SHADOW_WORKER=false`, so smoke exercises the manual admin endpoint only and never enables the background worker; the worker itself is covered by API unit tests with a mocked `processPending`. The SSE socket is bounded by an abort timeout and cancelled in a `finally` block, so a missing event fails the smoke run instead of hanging it. PostgreSQL repository behavior is covered at a mocked SQL boundary. To verify real persistence in a deployment, use the isolated Compose staging database and restart the API container after creating a record; no existing or live database should be targeted by tests.

## Stop and data lifecycle

```sh
docker compose --env-file v2/deploy/.env -f v2/deploy/compose.staging.yml down
```

This leaves the named staging database volume in place. Removing it is destructive and should be an explicit staging cleanup decision; do not remove or reuse a production volume. No migration should be run against a pre-existing/live database as part of these checks.

## Staging-only limitations and no cutover

This remains a staging-only deployment, not a production cutover. Production startup is gated by `validateRuntimeConfig()` (not enabled by the staging Compose stack, which stays `NODE_ENV=staging` with real payments default-off); see the real-payment bridge section above. The simulator is synthetic and its outcomes are not evidence of funds received. The Lago webhook inbox above only verifies signatures and stores events durably; the admin-triggered shadow step above (or the explicitly enabled shadow worker) only projects selected verified events into the separate shadow table and never creates a live payment — the only shadow-to-live path remains the explicit, separately flag-gated admin promotion endpoint (`CONFETTI_V2_LAGO_PROMOTION`, default off, non-production only). Separately, the opt-in real-payment bridge above (`CONFETTI_V2_REAL_PAYMENTS`, default off) initiates Lago payments and projects verified events into LIVE payments; it has been tested only with fakes in this repo and must not be pointed at real Lago endpoints without the rehearsal/approval gates in the readiness and cutover docs. There is also no production compose/TLS ingress, production authentication/session design, edge rate limiting, secret-manager integration, or operational approval; the real Lago bridge has not been rehearsed against a live endpoint. Access-attempt rate limiting is no longer per-process only: in staging (whenever `CONFETTI_V2_STORAGE` is not `memory`) the `/api/access` and read-guard limiters share the PostgreSQL-backed store described above (migration 006, database-clock `now()`, one atomic upsert per attempt, blocked attempts do not mutate the row, 10,000-key cap/prune with stale rows expiring within their window, and `rateLimiter` reported by `GET /api/health`), so multiple API replicas share the same limits; the memory wrapper remains only for the explicit local memory adapter. That shared DB limiter still does not replace trusted-proxy / real-IP handling (see the rate-limiting note above) or a production edge/ingress design. Do not expose this stack as a production service or treat successful simulator outcomes as real payments. A separately reviewed production-readiness/cutover plan (including a live Lago rehearsal) would be required before any production use of the bridge. See [production-readiness.md](production-readiness.md) for the concise production gap checklist (including `npm run check:production-config` usage) and [cutover-rollback-runbook.md](cutover-rollback-runbook.md) for the rehearsal/cutover/rollback runbook — **production cutover is NOT performed**, and production startup remains gated by `validateRuntimeConfig()` with the readiness blockers (no prod compose/TLS, no Lago live rehearsal, no secret manager, no verified backup/PITR/capacity) still open.
