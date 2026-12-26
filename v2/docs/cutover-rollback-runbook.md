# Confetti v2 cutover / rollback runbook — NOT PERFORMED

> **Production cutover has NOT been performed.** This runbook is a
> rehearsal and decision document only. Do not execute the DNS/TLS
> cutover steps against production without the explicit approval
> described below, and do not treat this file as evidence that any
> step has been done.

Companion documents: [production-readiness.md](production-readiness.md)
(gap checklist), [staging-deployment.md](staging-deployment.md)
(staging stack). Legacy production is `confetti.spidmax.win`.

## Approval gate (read first)

- A production cutover requires **explicit approval** recorded by the
  named decision-maker (below) before any production DNS or TLS
  change. Silence, a green preflight run, or a successful staging
  smoke test is **not** approval.
- Production startup is gated by `validateRuntimeConfig()`
  (`apps/api/src/main.ts` + `apps/api/src/config/runtime.ts`), not
  hard-refused: a production boot succeeds only with real payments
  enabled, Postgres storage, strong distinct tokens, explicit
  trusted-proxy hops, a configured Lago key/URL/webhook key, and all
  staging-only flags off (the preflight script checks the same
  shape). The production stack file exists
  (`deploy/compose.production.yml`, see "Production stack" below)
  but is unverified until deployed and rehearsed with real keys;
  a cutover still requires that deployment plus the approval
  gates below — it must not be smuggled in as part of a DNS switch.
- Owners (fill in names before any rehearsal that touches anything
  beyond a staging/isolated environment): cutover decision-maker,
  operator executing the switch, DNS/TLS owner, database owner,
  Lago/webhook owner, comms/on-call owner. Each go/no-go point below
  names the owner who must confirm it.

## Production stack

- **Compose file:** `deploy/compose.production.yml` (`db` / `api` /
  `web`; the `web` build selects `deploy/nginx.production.conf`,
  upstream `confetti-v2-prod-api:4101`). `api` and `web` are
  expose-only — no host ports are published.
- **Domain / TLS ingress:** via Dokploy — route the production
  domain to the `web` service (port 80) with TLS terminated at
  Dokploy, and set `CONFETTI_V2_TRUST_PROXY_HOPS` explicitly for
  that topology.
- **Database:** separate production database and volume
  (`confetti_v2_prod` / `confetti-v2-prod-db`), never the staging
  volume or credentials.
- **Required env names** (set in the environment/secret store;
  never recorded here with values):
  `CONFETTI_V2_DB_PASSWORD`, `CONFETTI_V2_ADMIN_TOKEN`
  (≥32 chars), `CONFETTI_V2_READ_TOKEN` (≥24 chars, distinct),
  `CONFETTI_V2_TRUST_PROXY_HOPS` (explicit, 0..5), `LAGO_API_KEY`,
  `CONFETTI_V2_LAGO_PUBLIC_KEY_B64`. Optional with Compose
  defaults: `LAGO_URL`, `LAGO_ADD_ON_CODE`, `MPESA_SHORTCODE`,
  `MERCHANT_NAME`, `CONFETTI_V2_SSE_MAX_CLIENTS`.
- **Rollback:** move the domain back to the legacy `confetti`
  service in Dokploy/DNS; there is no database merge back into
  legacy (see the rollback procedure below).
- **Starting state / callbacks:** v2 starts with an empty payments
  history (no legacy payment data is migrated), and `/callback`
  is **not** implemented — payment intake uses the Lago gateway
  path (`POST /api/pay`, `/api/gateway/webhook`).

## Pre-cutover checklist

- [ ] Production-readiness blockers reviewed; residual risks accepted
      in writing by the decision-maker (secrets manager, TLS/ingress,
      backups/PITR restore test, capacity, Lago live rehearsal).
- [ ] `npm run check:production-config` run against the
      production-target environment (key names/reasons only; never
      paste secret values into tickets, chat, or this file) and its
      failures triaged. Blockers are expected to remain; each one
      needs an explicit accept/mitigate decision.
- [ ] `CONFETTI_V2_TRUST_PROXY_HOPS` set explicitly for the real
      ingress topology (production: TLS at the ingress, API reachable
      only from the ingress). Direct API exposure would require `0`
      and no `X-Forwarded-For` trust — confirm that is not the plan.
- [ ] Sandbox simulator and Lago promotion confirmed false/unset for
      the production-target environment.
- [ ] Real-payment bridge configured for production:
      `CONFETTI_V2_REAL_PAYMENTS=true`, `LAGO_API_KEY` set (never
      printed), `LAGO_URL` https when set, `LAGO_ADD_ON_CODE`
      confirmed, `MPESA_SHORTCODE`/`MERCHANT_NAME` confirmed, and
      the Lago webhook routed to `POST /api/gateway/webhook` (legacy
      alias) or `POST /api/webhooks/lago` — both are the same signed
      handler. `GET /api/config` must report `realPayments: true`
      and `GET /api/health` must report
      `{"mode":"production","realPayments":true,...}`.
- [ ] Real Lago signing key provisioned via the secret manager and a
      signature-verified live-event rehearsal completed (or the
      residual risk explicitly accepted).
- [ ] Production database provisioned separately from staging (no
      staging volume, user, or password reuse); migrations rehearsed
      against a production-like copy; backup/PITR restore actually
      tested.
- [ ] DNS ownership, TTLs, and the legacy rollback target
      (`confetti.spidmax.win` → legacy production) confirmed with the
      DNS owner.
- [ ] Rollback decision points and abort criteria agreed (below).

## Dry-run / rehearsal steps (non-production only)

1. Build and test from `v2/`: `npm run build`, `npm test`,
   `npm run smoke`. Smoke uses loopback + the memory adapter only.
2. Bring up the isolated staging Compose stack with staging-only
   secrets and confirm `GET /api/health` reports the expected
   `rateLimiter` and `trustProxyHops` (staging default `1`).
3. Rehearse the exact command sequence below against staging (or a
   throwaway DNS name pointing at staging), including the rollback
   sequence, and time each step. Record durations; do not lower
   production TTLs on the basis of an unrehearsed guess.
4. Rehearse operator access: who can change DNS, who can terminate
   TLS, who can stop/start the new stack, and how approvals are
   recorded if the decision-maker is unreachable.

## Cutover sequence (requires approval; NOT performed)

1. **Go/no-go (decision-maker).** Confirm the checklist above and
   record explicit approval. **Abort point:** any unmet blocker
   without a written risk acceptance.
2. **Prepare (operator + DB owner).** Provision/verify the production
   database and ingress; apply rehearsed migrations; verify backups.
   Keep the legacy production service untouched and serving.
3. **Lower TTLs ahead of time (DNS owner)** per the rehearsal
   timings, so rollback DNS propagation is fast.
4. **TLS first (DNS/TLS owner).** Ensure certificates for the new
   production hostname are issued and terminate correctly at the
   ingress before DNS points at it.
5. **Switch DNS (DNS owner, on the decision-maker's recorded
   approval).** Point production traffic to the new ingress only;
   keep the API itself reachable only through that ingress.
6. **Watch window (all owners).** Monitor health, error rates, SSE,
   webhook intake, and DB load through the agreed soak period.

## Post-cutover verification commands

Run from a network position equivalent to a real client (not from
inside the isolated staging network), substituting the approved
production hostname:

```sh
curl -fsS https://<production-host>/api/health
# Expect: {"status":"ok","mode":"production","realPayments":true,"rateLimiter":"postgres","trustProxyHops":<configured>}
# trustProxyHops must equal the explicitly configured production value, and
# realPayments must be true for a production real-payment deployment.
curl -fsS https://<production-host>/api/config
# Expect: {"merchant":"<merchant>","paybill":"<paybill>","realPayments":true,"sandbox":false}

# Payments smoke (read-only unless the runbook owner approves a test write):
curl -fsS https://<production-host>/api/payments   # expect 200, or 401 read-access-required if the gate is on
curl -i https://<production-host>/api/payments/events -H 'Accept: text/event-stream' --max-time 5 || true
```

**Signed rehearsal webhook gate (production write).** Sending a
correctly signed rehearsal Lago webhook to production is a production
write: once accepted, the event is stored exactly once in the
production webhook inbox (and may then flow into shadow/live rows),
persisting beyond the smoke check. It therefore requires the named
decision-maker's *prior recorded approval specifically for that
signed rehearsal webhook write* before it is sent — approval of the
payments smoke, or a general runbook-owner test-write approval for
the read-only payments checks above, does **not** authorise it.
Record that approval (approver, time, and the rehearsal event's
identifier — never any signing secret or signature) with the
cutover decision record before sending. Without that prior recorded
approval, do only the bad-signature rejection check against
production (which must not be stored) and send any correctly signed
rehearsal event only to staging/isolated environments.

Also verify: TLS chain/hostname for the production name; admin
`GET /api/admin/status` with the production admin bearer returns
`{"status":"ok",...}` (never print the bearer); a Lago webhook with a
bad signature is rejected and — only under the signed rehearsal
webhook gate above, with its prior recorded approval in place — a
correctly signed rehearsal event is accepted exactly once;
dashboards/alerts fire on a synthetic error; and the read-access
cookie is only sent over HTTPS (`Secure`).

## Rollback procedure

Rollback is a DNS decision, executed by the DNS owner on the
decision-maker's instruction (or by the on-call owner if the abort
criteria below are met and the decision-maker is unreachable, with
the decision recorded afterwards):

1. **Point production DNS back to the legacy production target
   for `confetti.spidmax.win`** (the pre-cutover legacy service).
   This is the rollback; there is no in-place database merge back
   into legacy.
2. Confirm legacy production serves traffic and its health/callback
   checks pass.
3. **Keep the new production/staging database intact.** Do not delete
   volumes, truncate tables, or run destructive cleanup as part of
   rollback — rows written during the cutover window are the audit
   record and may need reconciliation. Any cleanup is a separate,
   explicitly approved staging/data decision.
4. Preserve logs, webhook inbox/shadow rows, and the preflight output
   (key names/reasons only) for the post-incident review.
5. Announce rollback, open the incident/decision record, and agree
   what must change before any second attempt.

### Decision points / abort criteria

| Point | Owner | Abort / roll back if |
| --- | --- | --- |
| Pre-DNS go/no-go | Decision-maker | Approval not recorded, or a blocker lacks written risk acceptance. |
| TLS/ingress check | DNS/TLS owner | Certificate/hostname verification fails from an external client. |
| Post-switch soak | On-call owner | Health errors, webhook signature failures, SSE/DB saturation, or payment-read errors breach agreed thresholds. |
| Any time | Decision-maker or on-call | Legacy production is unreachable as a rollback target, or data written to the new DB cannot be accounted for. |

Stop-the-line rule: any owner may call abort before the DNS switch.
After the switch, rollback (DNS back to legacy) is the default
response to a breached abort criterion — diagnose on the new stack
only after traffic is safely back on legacy.
