# Confetti v2 production readiness — gap checklist

Status: **NOT production-ready.** This document is a gap checklist for
a future, separately reviewed production effort. It does not authorise
a deployment, and no production cutover has been performed.

The application **still refuses `NODE_ENV=production`**:
`apps/api/src/main.ts` throws during startup in production
("Confetti v2 foundation is development-only; production startup is
intentionally disabled."). The only supported runtime in this repo
remains the staging Compose stack (`NODE_ENV=staging`, see
[staging-deployment.md](staging-deployment.md)), with its
staging-only limits: synthetic simulator outcomes are not evidence of
funds received, there is no provider payment verification on the live
path, and the Lago path is signature-verified inbox plus flag-gated
shadow processing/promotion that copies already-verified fields — it
does not verify funds with any provider.

## Preflight script

```sh
# from v2/
npm run check:production-config
# equivalent to:
node scripts/check-production-config.mjs
```

`scripts/check-production-config.mjs` exports
`checkProductionConfig(env)` and, when run as a CLI, reads
`process.env`, prints grouped Failures / Warnings / Blockers sections
using **key names and reasons only (never values)**, and exits `0`
only when there are no failures and no blockers (`1` otherwise).
Because the blockers below are always present today, the CLI
currently exits `1` even for a well-formed environment — by design:
a clean config alone does not make this stack production-ready. Run
it against a production-target environment (never against staging
secrets) as one gate among several, not as a readiness verdict.

What it validates (failures): `NODE_ENV=production`; admin token
present, ≥32 chars, placeholder-free, distinct from the read token;
read token present (gate on), ≥24 chars, placeholder-free, distinct
from the admin token; DB password ≥24 chars, placeholder-free,
distinct from both tokens; `CONFETTI_V2_STORAGE` unset or `postgres`
(`memory`, and any other unrecognized value, fail — production must
use Postgres); `DATABASE_URL` parseable with the URL constructor,
with a `postgres://`/`postgresql://` scheme, no staging DB/user
names, no loopback hostname (`localhost`, `127.0.0.1`, `::1`, or
`0.0.0.0`), a placeholder-free username and embedded password, and an
embedded password of ≥24 chars when one is present;
`CONFETTI_V2_TRUST_PROXY_HOPS` explicitly set and an integer
`0..MAX_TRUSTED_PROXY_HOPS` (the script exports
`MAX_TRUSTED_PROXY_HOPS`, parity-tested against
`src/auth/trusted-proxy.ts`); sandbox simulator, Lago promotion, and
the Lago shadow staging-only flags (`CONFETTI_V2_LAGO_SHADOW_PROCESSING`,
`CONFETTI_V2_LAGO_SHADOW_WORKER`, and
`CONFETTI_V2_LAGO_SHADOW_CORRECTION`) false/unset; and, when Lago
webhooks are enabled, a plausible base64-encoded PEM public key.
Hops `0` is a warning, not a failure (see trusted proxy below).

## Gap checklist

| Area | Current state in this repo | Still required before production |
| --- | --- | --- |
| Secrets | Env-var only; staging Compose requires staging-only admin/DB secrets. No secret manager. | Production secrets in a secret manager with rotation, least-privilege access, and audit; independent admin/read/DB values satisfying the preflight script. |
| Trusted proxy / real-IP | `CONFETTI_V2_TRUST_PROXY_HOPS` (default `1`) controls which `X-Forwarded-For` entry becomes the rate-limit client key; `0` ignores the header and uses `request.ip`/socket. Staging Nginx is the one trusted hop and the API is `expose`-only. `GET /api/health` reports `trustProxyHops`. | Production must terminate TLS at the ingress, make the API reachable **only** from that ingress, strip client-supplied `X-Forwarded-For`, and set hops explicitly to the real number of trusted hops. Direct exposure requires `0` and then no `XFF` trust at all. Never raise hops to "find" a client IP. |
| TLS / ingress | No production compose, TLS, or ingress config in this repo; staging is plain HTTP on a chosen host port via Nginx. | Reviewed production ingress with TLS certificates/renewal, HSTS/redirect policy, and the API network-isolated behind it. The `Secure` read cookie relies on this. |
| Database / backups | Staging PostgreSQL 16 via Compose with a named staging volume; idempotent migrations `001`–`006`. | Production database provisioning, verified backups with point-in-time recovery (PITR) tested by an actual restore, connection/manageability limits, and no reuse of the staging volume or credentials. |
| Observability | Health endpoint, container logs; no production monitoring/alerting composition in repo. | Logs/metrics/tracing, uptime and error alerting, SSE/DB saturation signals, and an on-call owner who receives them. |
| Rate limiting | PostgreSQL-backed shared access limiter (10 per 5 min per client key) for `/api/access` and failed read-guard attempts, plus an SSE client cap. | Edge/ingress rate limiting in addition to (not instead of) the app limiter, with the trusted-proxy settings above; capacity-tested limits. |
| Migrations | Additive, idempotent `001`–`006` applied at API startup against the staging DB. | A reviewed production migration plan: rehearsal against a production-like copy, ordering/rollback, concurrent-boot behaviour, and who may run destructive changes (default: nobody without explicit approval). |
| Lago signing / event rehearsal | Signature verification with a configured public key works in staging/smoke fixtures; no real production key or live event verified. | Provision the real Lago signing key through the secret manager, verify signature failure modes, and rehearse a live-event flow end to end in a controlled window before relying on it. |
| Promotion policy | Lago promotion (`CONFETTI_V2_LAGO_PROMOTION`) and the sandbox simulator are staging-only flags, refused in production and flagged as failures by the preflight script when on. | An explicit, approved production policy for if/when promotion may ever be enabled, by whom, with what reconciliation — or a decision that it stays disabled. Default remains off. |
| Runbook | [cutover-rollback-runbook.md](cutover-rollback-runbook.md) exists but the cutover is **NOT performed**. | Named decision-makers/owners, rehearsed DNS/TLS cutover and rollback, and explicit approval recorded before any production DNS change (see the runbook). |
| Capacity | Single-API staging stack; process-local SSE with no replay; no load evidence. | Capacity plan and load test for payments reads, SSE clients, webhook bursts, and DB connections at expected production scale. |

## Explicit non-claims

- Passing `npm run check:production-config` with zero failures would
  still leave every blocker above open; do not describe the stack as
  production-ready on config grounds alone.
- Do not expose the staging stack as a production service, point
  production DNS at it, or reuse staging credentials/data volumes in
  production.
- Simulator successes, shadow rows, and promoted staging rows are
  not proof of real payments received.
