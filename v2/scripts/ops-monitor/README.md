# Production delivery monitor (phase 1)

Offline verification from repository root (Node 22+):

```sh
node --test v2/scripts/ops-monitor/*.test.mjs
```

The tests inject fake file and HTTP responses and run the actual script text with a stub `exec`. They do not open the CLI config or contact production.

## Installation after review

- Install the reviewed `runner.mjs` at `/opt/confetti-v2/v2/scripts/ops-monitor/runner.mjs` and its matching dependency at `/opt/confetti-v2/v2/scripts/delivery-check.mjs`. Use trusted, non-writable-by-others files, a trusted Node on PATH, and the account whose HOME holds the Dokploy CLI config. If the installation root differs, edit the one literal command in `automation.txt` before installation. Do not run from a mutable worktree.
- Use `automation.txt` verbatim as an OpenClaw **script payload** (`kind: script`, not a boolean trigger), with a single exec call, at least 40 seconds payload timeout and a reviewed private notification destination. No agent turn, shell wrapper, arguments, token environment variables or generated credential files required. Do not enable runtime debug logging or network tracing.
- The trusted control-plane origin and API key come exclusively from `$HOME/.openclaw/tools/lib/node_modules/@dokploy/cli/config.json` (`url` must be a bare HTTPS origin, `token` an API key). Protect this file and HOME; the configured origin is authoritative. No CLI fallback. The only control-plane request is GET `/api/trpc/compose.one` with JSON-wrapped input and `result.data.json` response (5 s, 1 MiB). Verify that envelope and the `composeId/name/owner/repository/branch/env` fields against the installed Dokploy version during authorized commissioning. No live validation was performed here.
- Public checks are pinned to `https://confetti.spidmax.win`; redirects are denied. The runner uses only single-line literal settings from the verified production Compose environment, ignores origin overrides, and never sources shell code. Both modes check `/api/health` and `/api/admin/delivery-health` (independent `CONFETTI_V2_ADMIN_TOKEN`, 5 s JSON deadline) alongside the stream probe.

## Stream mode and prerequisites

Set `CONFETTI_V2_OPERATIONS_ENABLED` consistently on every replica and in the trusted Compose environment (standalone checker: its supplied environment). Never infer mode from a response or fall back on an auth error. Use HTTPS, disable proxy buffering and suppress header, body and cookie logging.

- **`false` or unset** (Compose default): `CONFETTI_V2_READ_TOKEN` is required. Only `/api/payments/events` receives this bearer. A complete `ping` or `payment` frame must arrive within 22 s (15 s heartbeat); failure raises `sse`.
- **`true`**: the global payments route is absent. Do not re-enable it. Provision a dedicated, least-privileged **screen** account for one monitored merchant. Set `CONFETTI_V2_MONITOR_BUSINESS` to its exact slug (`spidmax-cyber`, `spidmax-wifi` or `spidmax-wallet`) and `CONFETTI_V2_MONITOR_SESSION` to the raw 43-character base64url value of its current `__Host-confetti_ops` cookie, not a login code or cookie header. Keep these monitor settings in the protected Dokploy Compose environment only, not in the app container or script. The API still requires its independent read protection; the checker never sends the read bearer in this mode.
- The session cookie goes only to `/api/operations/me` and, after matching screen role and business, `/api/operations/events`. Require a complete screen JSON snapshot within 10 s (an empty array is valid). Missing/expired session, wrong scope or unavailable/malformed stream raises `scoped-sse`, even when API and metrics are healthy. No login, session renewal, writes or global fallback. **Sessions expire after 12 hours** or sooner on rotation/revocation. Arrange authorized secure replacement before expiry; without that prerequisite unattended scoped monitoring will alert rather than report false health. One screen does not certify every tenant.
- Other flag values fail as `configuration`. Install checker, runner and template together so the scoped alert code is recognized. The 35 s exec wait covers the 5 s control-plane request plus either probe sequence.

A successfully reported incident exits zero like a healthy result, so `exec` does not append failure text. The template accepts only the runner's compact JSON format and known codes. Execution errors, unexpected status, nonzero exit or malformed output become `monitor`. `dokploy` means control-plane access/response failure; `configuration` means local config read/parse, target or credential failure. Only a canonical code list is persisted. New and changed incidents notify once, healthy runs remain silent except for one recovery. A stopped scheduler cannot report its own failure.

**Backup freshness is not monitored.** No documented metadata-only, successful backup completion timestamp tied to the production backup was established from the permitted compose lookup. Schedule configuration or last invocation alone does not prove a completed backup. No schedule/log queries, backup operations or changes are made. A delivery recovery says nothing about backups.
