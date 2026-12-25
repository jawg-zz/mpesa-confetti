# Confetti v2 foundation

This is an isolated migration foundation under `v2/`; legacy `server.js`, `public/`, root package metadata and Docker setup remain untouched. The React + TypeScript + Vite dashboard is deliberately a preview shell. The NestJS API has a real local entry point on `127.0.0.1:4101`, health, validated payment-draft and bearer-guarded admin-status endpoints. Payment drafts are in-memory and no payment provider is contacted.

The SQL migration creates only the `confetti_v2` schema, with constrained payment records and a migration ledger. It does not import or modify legacy data. Rehearsal requires a loopback database whose name clearly indicates a disposable test/rehearsal database; migration runs inside a transaction and rolls back even on success.

## Local run

From `v2/`: `npm install`, `npm run build`, then in separate terminals `npm run start:api` and `npm run dev:web`. API binds loopback by default and refuses `NODE_ENV=production` because this foundation is not production-ready. For admin status set `CONFETTI_V2_ADMIN_TOKEN` to a local-only random development value; never reuse production secrets.

## Migration rehearsal

Use a disposable local PostgreSQL database named with `test`, `rehearse`, `disposable`, or `scratch`, then set `CONFETTI_REHEARSAL_DATABASE_URL` and run `npm run db:rehearse`. The runner rejects non-loopback hosts and ambiguous names, verifies objects, and rolls back. This is not a production migration or cutover process.

## Staging container setup

A separate two-container Compose recipe lives in `deploy/`: the API is reachable from the Nginx frontend over the private network, while the browser uses same-origin `/api` routes. See [staging-deployment.md](staging-deployment.md) for required environment values, health checks, commands, and explicit non-production limits. The Compose API uses `NODE_ENV=staging` because the current API entry point intentionally refuses `NODE_ENV=production`.
