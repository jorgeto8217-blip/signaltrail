# Deployment runbook

SignalTrail runs as four processes from two images built by the root `Dockerfile`:

| Process | Image (target) | Command | Needs |
|---|---|---|---|
| Migrations (+ optional demo seed) | `api` | `node_modules/.bin/prisma migrate deploy` | PostgreSQL |
| API | `api` | `node dist/main.js` (default) | PostgreSQL, migrations applied |
| Worker (webhook normalization + outbox relay) | `api` | `node dist/worker.js` | PostgreSQL, migrations applied |
| Web UI | `web` | `node apps/web/server.js` (default) | the API, an API token |

Redis runs in the Compose stack but nothing uses it yet; the worker's queues are PostgreSQL tables.

## Local production-style stack

```bash
cp .env.example .env          # adjust ports or passwords if needed
pnpm app:up                   # build images, start postgres → migrate → api, worker, web
docker compose logs migrate   # demo API tokens and the demo webhook secret
```

`migrate` applies the migrations and, unless `SIGNALTRAIL_SEED_DEMO=0`, loads the two synthetic demo workspaces. The seed refuses to run with `NODE_ENV=production`, so the Compose command runs it with `NODE_ENV=development`; never point it at a database with real data. Every seed run revokes the previous seed tokens and prints new ones, so each `pnpm app:up` that runs `migrate` again issues new tokens; copy the token after the last run.

The web container reads the API with `SIGNALTRAIL_API_TOKEN`. Put a token from the `migrate` log into `.env`, then recreate the web container:

```bash
docker compose --profile app up -d --no-deps web
```

`--no-deps` keeps Compose from running `migrate` again, which would seed again and revoke the token you just copied.

Without a token the web pages show that the API refused the request; `/health` still answers. Open `http://127.0.0.1:3000/workspaces/ws_demo/incidents/inc_demo_checkout_outage` for the demo incident. `pnpm app:down` stops everything and keeps the database volume (`docker compose --profile app down -v` deletes it).

## Configuration

| Variable | Process | Default | Notes |
|---|---|---|---|
| `DATABASE_URL` | migrate, API, worker | — | Required. Use `sslmode=require` (or stricter) for a database on another host. |
| `API_HOST`, `API_PORT` | API | `0.0.0.0`, `4000` in the image | |
| `TRACE_EXPORT` | API, worker | `none` | `log` prints spans as JSON lines. |
| `METRICS_TOKEN` | API, worker | unset | ≥16 characters turns on `GET /metrics` (bearer token). |
| `WORKER_METRICS_PORT`, `WORKER_METRICS_HOST` | worker | unset, `127.0.0.1` | Needs `METRICS_TOKEN`. Set the host to `0.0.0.0` to scrape from another container. |
| `WORKER_IDLE_MS` | worker | `1000` | Poll interval when nothing is due. |
| `OUTBOX_PUBLISH_URL`, `OUTBOX_PUBLISH_TOKEN`, `OUTBOX_PUBLISH_TIMEOUT_MS` | worker | unset (print to stdout), unset, `10000` | |
| `OUTBOX_MAX_ATTEMPTS`, `OUTBOX_LEASE_MS` | worker | `8`, `60000` | |
| `SIGNALTRAIL_API_URL`, `SIGNALTRAIL_API_TOKEN` | web | `http://localhost:4000`, unset | Read on the server at request time; the token never reaches the browser. |
| `PORT`, `HOSTNAME` | web | `3000`, `0.0.0.0` in the image | |

Secrets (database password, API token, metrics and outbox tokens, webhook secrets) come from the environment only. Nothing in the images holds a credential.

## Start order and health

1. PostgreSQL is reachable.
2. Migrations finish (`prisma migrate deploy` exits 0). It applies only migrations that are not recorded yet, so running it again is safe.
3. API and worker start. Several workers can run at once: deliveries and outbox messages are claimed with `FOR UPDATE SKIP LOCKED` and leases.
4. Web starts once the API answers `GET /health`.

Both images have a `HEALTHCHECK` on `GET /health` (`{"status":"ok"}`). The checks are liveness only: the API's does not query the database and the web's does not call the API. The worker serves no HTTP unless `WORKER_METRICS_PORT` is set, so its container has no health check — watch its JSON log lines (`worker started`, and nothing after `worker stopped`).

The API and the worker stop cleanly on `SIGTERM` (the API finishes open requests, the worker finishes its current round and logs `worker stopped`).

## Upgrading

1. Build and push new images tagged with the commit SHA.
2. Back up the database ([recovery.md](recovery.md#back-up-and-restore-the-database)), then run the migration command from the **new** `api` image once. So far migrations add tables, columns, constraints and triggers (the only change to an existing constraint widens it), so the running old version keeps working against the new schema; check each new migration for this before relying on it.
3. Replace the API and worker containers, then the web container.
4. Check `GET /health` on API and web, the worker's `worker started` line, and `GET …/failed-jobs` for a workspace you know.

Roll back by redeploying the previous images. Do not roll migrations back by hand; if a migration itself failed, see [recovery.md](recovery.md#a-migration-failed).

## Checked so far

The image steps were replayed outside Docker on a clean copy of the repository: frozen-lockfile install, the three builds, `pnpm deploy --prod` + `prisma generate`, then the deployed API bundle ran `prisma migrate deploy`, the seed (refused under `NODE_ENV=production`, idempotent when run twice), the API, `worker --once` and the polling worker with `SIGTERM`, and the standalone web server rendered the demo incident against it. Docker itself is not available on the development machine, so `docker build` and the Compose `app` profile run only in CI (`containers` job).
