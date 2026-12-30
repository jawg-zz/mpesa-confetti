# Production delivery monitor (phase 1)

Offline verification from repository root (Node 22+):

```sh
node --test v2/scripts/ops-monitor/monitor.test.mjs
```

The tests inject fake file and HTTP responses and run the actual script text with a stub `exec`. They do not open the CLI config or contact production.

## Installation after review

- Install the reviewed `runner.mjs` at `/opt/confetti-v2/v2/scripts/ops-monitor/runner.mjs` and its unchanged dependency at `/opt/confetti-v2/v2/scripts/delivery-check.mjs`. Use trusted, non-writable-by-others files, a trusted Node on PATH, and the account whose HOME holds the Dokploy CLI config. If the installation root differs, edit the one literal command in `automation.txt` before installation. Do not run from a mutable worktree.
- Use `automation.txt` verbatim as an OpenClaw **script payload** (`kind: script`, not a boolean trigger), with a single exec call, at least 40 seconds payload timeout and a reviewed private notification destination. No agent turn, shell wrapper, arguments, token environment variables or generated credential files required. Do not enable runtime debug logging or network tracing.
- The trusted control-plane origin and API key come exclusively from `$HOME/.openclaw/tools/lib/node_modules/@dokploy/cli/config.json` (`url` must be a bare HTTPS origin, `token` an API key). Protect this file and HOME; the configured origin is authoritative. No CLI fallback. The only control-plane request is GET `/api/trpc/compose.one` with JSON-wrapped input and `result.data.json` response (5 s, 1 MiB). Verify that envelope and the `composeId/name/owner/repository/branch/env` fields against the installed Dokploy version during authorized commissioning. No live validation was performed here.
- Only the two single-line literal bearer tokens from the verified production compose environment are used, in memory. Public checks are pinned to `https://confetti.spidmax.win`; redirects are denied. The existing checker probes health, SSE and protected metrics concurrently (5 s, SSE 22 s). This runner intentionally ignores compose origin overrides and does not source shell code.

A successfully reported incident exits zero like a healthy result, so `exec` does not append failure text. The template accepts only the runner's compact JSON format and known codes. Execution errors, unexpected status, nonzero exit or malformed output become `monitor`. `dokploy` means control-plane access/response failure; `configuration` means local config read/parse, target or credential failure. Only a canonical code list is persisted. New and changed incidents notify once, healthy runs remain silent except for one recovery. A stopped scheduler cannot report its own failure.

**Backup freshness is not monitored.** No documented metadata-only, successful backup completion timestamp tied to the production backup was established from the permitted compose lookup. Schedule configuration or last invocation alone does not prove a completed backup. No schedule/log queries, backup operations or changes are made. A delivery recovery says nothing about backups.
