# Confetti payment data migration plan (proposal)

**Scope:** planning only. This document is based on repository code and SQL, not a database inspection. No database connection, data copy, provider call, deployment, or cutover was performed. It describes a future migration that must be separately approved and rehearsed against a disposable local database before any live action.

## Evidence-backed current state

### Legacy objects and responsibilities

The legacy application creates two unqualified tables in `/tmp/confetti/server.js` in `ensureSchema()` (lines 116–135):

- `gateway_events` (lines 118–125): durable inbox for Lago webhook events. Columns: `id bigserial PRIMARY KEY`, `unique_key text UNIQUE`, `webhook_type text`, `payload jsonb NOT NULL`, `received_at timestamptz NOT NULL DEFAULT now()`, `processed_at timestamptz`, and `locked_at timestamptz`. The `POST /api/gateway/webhook` handler (lines 70–105) verifies the Lago signature before enqueueing. With a database pool it inserts with `ON CONFLICT (unique_key) DO NOTHING`; the worker processes queued events (see `processGatewayEvents`, around lines 374–407). If no database pool is enabled, a process-local `processedWebhookKeys` set deduplicates only in memory (lines 99–105).
- `payments` (lines 127–135): persisted payment feed/outcome. Columns: `transaction_id text PRIMARY KEY`, `payer text`, `amount numeric`, `phone text`, `success boolean NOT NULL`, `paid_at timestamptz NOT NULL`, and `created_at timestamptz NOT NULL DEFAULT now()`. Startup reads only the newest 100 by `created_at` (lines 136–150). `addPayment` upserts by transaction ID and permits a failed row to upgrade to success, but does not downgrade success to failure (lines 222–251). `GET /api/payments` returns the in-memory feed, whose code caps it at 100 (around lines 549–556).

Other verified responsibilities:

- `POST /callback` is the Daraja STK callback route (`/tmp/confetti/server.js` line 478 and following); successful/failed callback results feed `addPayment`. The README documents the route at `/tmp/confetti/README.md` lines 101–115. The separate `server.js` lines 708–715 construct the callback URL for Daraja requests.
- `POST /api/admin/purge` deletes rows from legacy `payments` and clears process-local tracking, and requires `CONFETTI_ADMIN_TOKEN` (server.js around lines 415–437). This is destructive and is not part of migration execution.
- `GET /api/health` counts legacy `payments` and unprocessed `gateway_events` when a pool exists (server.js around lines 449–455).
- Lago reconciliation can recover succeeded invoices into the feed; `reconcileInvoices` and `handleGatewayEvent` are in server.js around lines 300–368. Provider verification and reconciliation are legacy application behavior, not a v2 migration mechanism.

### Current v2 objects and behavior

- `v2/database/migrations/001_v2_foundation.sql` creates `confetti_v2.payments` and `confetti_v2.schema_migrations` only. It does not create a webhook inbox or import legacy rows.
- `confetti_v2.payments` columns: `id uuid PRIMARY KEY`, `status text` constrained to `pending|succeeded|failed`, `method text` constrained to `mpesa|card`, `amount_minor bigint` constrained to 100–100000000, `currency char(3)` default/constrained to KES, `payer_label text`, `provider_reference text`, and `created_at/updated_at timestamptz`. A partial unique index makes non-null `provider_reference` unique; `created_at` is indexed.
- `v2/apps/api/src/module.ts` currently stores payment drafts in memory. `POST /payments` validates and creates a pending draft; the code explicitly makes no provider call. `GET /payments` reads that in-memory list. The current API does not implement the legacy webhook or callback routes.
- `v2/docs/architecture.md` describes the v2 schema as additive and the rehearsal runner as transactionally rolled back. These are foundation properties, not proof of a live migration.

## Proposed mapping (not yet implemented)

| Legacy source | Candidate v2 target | Mapping / caveat |
| --- | --- | --- |
| `payments.transaction_id` | `confetti_v2.payments.provider_reference` | Candidate only. Legacy transaction IDs can represent invoice IDs or M-Pesa receipts; determine namespace/provider and collision behavior before mapping. v2 index is unique only for non-null values. |
| legacy row identity | `confetti_v2.payments.id` | Generate a stable deterministic UUID from a documented namespace + source key, or maintain a durable source-to-target map. Do not generate a fresh random UUID on each retry. No legacy UUID exists. |
| `payments.success` | `payments.status` | Proposed `true -> succeeded`, `false -> failed`. Confirm whether all legacy rows are final outcomes; legacy source has no explicit pending state in this table. |
| payment method | `payments.method` | Unknown from the legacy `payments` columns. Some paths are Daraja/M-Pesa; Lago supports M-Pesa and Paystack/card flows, but the persisted row does not store a method. Do not infer every row's method without an evidenced source. |
| `payments.amount` | `payments.amount_minor` | Unknown unit/rounding contract from the table declaration alone. Code uses whole-looking amounts and Lago conversion via cents in some paths; establish historical semantics and exact safe conversion before backfill. |
| `payments.payer` | `payments.payer_label` | Candidate direct mapping, but verify privacy/retention and formatting policy. |
| `payments.phone` | no direct v2 field | v2 foundation has no phone column. Decide whether to retain encrypted/contact data elsewhere, map only a masked label, or intentionally omit it. |
| `payments.paid_at` | `payments.created_at` or another outcome timestamp | Not equivalent by definition: legacy `paid_at` is outcome time; v2 `created_at` is row creation. v2 has no `paid_at`/settled-at field. Requires a schema/product decision; do not silently map timestamps. |
| `payments.created_at` | `payments.created_at` | Candidate source timestamp mapping; preserve separately from outcome time only if desired semantics are confirmed. |
| `gateway_events.unique_key` | no current v2 target | No webhook inbox table exists in migration 001. Add a separately designed v2 inbox before routing webhooks to v2; preserve source keys and uniqueness. |
| `gateway_events.webhook_type,payload,received_at,processed_at,locked_at` | no current v2 target | No equivalents in v2 foundation. Define payload retention/redaction, processing state, lease/retry semantics, and audit needs before implementation. |

## Phased path and gates

These are proposed future steps; none are authorized or executed by this plan.

1. **Inventory and contract decision (read-only).** On an explicitly approved, read-only source snapshot, determine row counts, key nullability/uniqueness, status distribution, date ranges, amount units, payment-method attribution, transaction-ID namespaces, and webhook backlog/retention. Resolve the mapping gaps above. Gate: no unexplained key collisions, unclassified payment methods/amounts, or unprocessed webhook behavior.
2. **Design additive v2 inbox and migration ledger.** Define durable event dedupe key, raw/normalized payload retention, verification boundary, retry/lease and processing states, and payment-to-event correlation. Add schema only in a reviewed v2 migration. Gate: constraints and redaction policy reviewed; provider webhook signature handling and replay semantics specified. Do not copy/accept legacy webhook payloads through an unverified path.
3. **Disposable rehearsal and validation.** Take a consistent, access-controlled snapshot of the approved source into a clearly disposable local database, then test an idempotent backfill. Validate source/target counts by status and date, key coverage, duplicate/collision counts, amount conversion totals, timestamp mapping, and representative records. Gate: exact reconciliation, deterministic rerun produces no extra rows or changed terminal outcomes, and failures leave source untouched and target transaction rolled back or resumable by recorded checkpoint.
4. **Shadow/dual-read (only after implementation and approval).** Keep legacy as the sole writer/source of truth. Compare v2 results against legacy for a defined observation window; do not make payment decisions from v2 until parity and webhook behavior are demonstrated. Avoid uncoordinated dual writes: if dual-write is later chosen, use a transactional outbox or another explicit retryable design, not best-effort parallel requests.
5. **Controlled cutover.** After an explicit operational approval, freeze or checkpoint the source, drain and account for legacy pending events, run final idempotent delta backfill, verify parity, then switch one clearly defined read/write path. Preserve legacy tables and the ability to route back; do not run the destructive legacy purge endpoint as part of cutover.
6. **Rollback/retirement.** Predefine a short rollback window and exact trigger thresholds. Rollback reads/writes to the legacy path only if event ownership and writes can be reconciled without loss/duplication. Keep both schemas until reconciliation and retention approval; retire legacy objects only through a separate reviewed change after rollback is no longer required.

## Idempotency and consistency requirements

- Use a stable source identity for each payment. A retry must resolve to the same v2 `id`; enforce uniqueness for the chosen legacy source key (or a namespaced equivalent), not just a random generated ID.
- Preserve legacy dedupe semantics: `gateway_events.unique_key` is unique when non-null, and `payments.transaction_id` is the primary key. Determine behavior for null/missing webhook unique keys before migration.
- Preserve the observed monotonic outcome rule in `addPayment`: failed may upgrade to succeeded, successful must not downgrade. Make this an explicit, tested v2 transition rule; the current v2 SQL only constrains allowed status strings and does not enforce transition monotonicity.
- Re-running a completed batch must not duplicate payment rows or replay side effects. Backfill should not invoke payment providers or emit user-facing “new payment” events.
- Webhook dedupe, payment upsert, and event completion need a defined atomicity/recovery model. Current v2 has no event inbox, so dual-read/writes are not safe to start based on the foundation schema alone.

## Validation, rollback, and unresolved questions

Before any execution, answer and record:

- What exact production database(s), schemas, and owner-approved snapshot process are in scope? **Unknown from source.**
- Are legacy `payments.amount` values whole KES, cents, or mixed by payment path? What rounding/overflow policy is valid for v2 `amount_minor`? **Unknown from table definition; inspect historical writer behavior/data under approved access.**
- Can every historical payment be attributed to `mpesa` or `card`? **Not represented in legacy table columns; unknown.**
- Which transaction ID namespaces can overlap, and are Lago invoice IDs and Daraja receipt IDs both stored? **Code uses both kinds of identifiers in payment flows, but stored-row composition and collision frequency are unknown.**
- Should legacy `paid_at` be represented as settlement time, and does v2 need a dedicated `paid_at` column? **Unresolved.**
- What phone/contact retention and masking rules apply? **Unresolved.**
- What is the webhook provider retry window, payload retention requirement, and behavior for missing `X-Lago-Unique-Key`? **Unresolved.**
- How should rows/events in flight at cutover be owned, drained, or replayed? **Unresolved.**
- What parity thresholds, observation period, rollback owner, and rollback decision authority are required? **Unresolved.**

Minimum gates: approved mapping and privacy review; successful disposable rehearsal; deterministic rerun; no unexplained reconciliation differences; webhook replay/idempotency tests; explicit cutover approval; and a tested rollback procedure that does not delete or overwrite the legacy source.
