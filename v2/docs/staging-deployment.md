# Confetti v2 staging containers

This is an isolated staging recipe for the `v2/` workspace. It does not modify the root legacy Dockerfile or legacy application. It builds two images: a multi-stage Node/NestJS API image and a Vite-built static frontend served by Nginx. Nginx proxies same-origin `/api/*` requests to the API on the private Compose network; only the frontend publishes a host port.

## Requirements and configuration

- Docker Engine with the Compose v2 plugin.
- A staging-only admin bearer value supplied as `CONFETTI_V2_ADMIN_TOKEN`. Compose refuses to start without it. Keep this value out of source control and do not reuse a production credential. For local staging, copy `deploy/.env.example` to `deploy/.env` and replace the placeholder with a long random value; `.env` is ignored by the v2 Docker build context.
- Optional `CONFETTI_V2_WEB_PORT` (defaults to `8080`). The browser-facing app and API health route are served on that port, at `/` and `/api/health` respectively.

The API binds `0.0.0.0:4101` inside the Compose network because the current Nest bootstrap requires explicit `CONFETTI_ALLOW_EXTERNAL_BIND=true` for a non-loopback bind. Port 4101 is exposed only to Compose peers, not published on the host. The API health check calls `http://127.0.0.1:4101/api/health`; the web container has its own `/healthz` check. The web service waits for the API health check before starting.

## Build and run

From the repository root:

```sh
cp v2/deploy/.env.example v2/deploy/.env
# Edit v2/deploy/.env and set a unique staging-only CONFETTI_V2_ADMIN_TOKEN.
docker compose --env-file v2/deploy/.env -f v2/deploy/compose.staging.yml up --build -d
```

Open `http://localhost:8080` (or your chosen `CONFETTI_V2_WEB_PORT`). Check the routed API with `curl -fsS http://localhost:8080/api/health`. Stop the stack with:

```sh
docker compose --env-file v2/deploy/.env -f v2/deploy/compose.staging.yml down
```

The deploy recipe can be built from the v2 directory as well:

```sh
cd v2
docker compose --env-file deploy/.env -f deploy/compose.staging.yml up --build -d
```

## Staging-only limitations

This is not a production deployment or cutover plan. The API intentionally rejects `NODE_ENV=production`; Compose uses `NODE_ENV=staging` to retain that guard while exercising a production-style multi-stage build. The health JSON currently reports `mode: "development"` because the API is a development foundation. Payment drafts are in-memory and reset when the API container restarts; requests do not contact M-Pesa, a payment provider, or any external billing service. The workspace currently has no persistence, TLS/ingress, rate limiting, operational secret manager, or production authorization/session design. Do not expose this stack as a production service.
