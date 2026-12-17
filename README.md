# SignalTrail

**Evidence-backed incident investigation.** SignalTrail combines pull requests, CI checks and deployments into one incident timeline and links every finding to its evidence. It keeps observed facts, deterministic correlations and hypotheses clearly separate.

> **Status:** early development, following a 6-week roadmap (see below). The core demo replays a synthetic outage and needs no external credentials.

## The problem

When a release fails, on-call engineers have to piece together what changed across pull requests, CI checks and deployments, often under pressure. They need:

- one ordered timeline of everything that changed
- correlations that say how strong they are (same commit vs. just close in time)
- suggestions they can check against real evidence

SignalTrail provides that timeline and never presents a match as proof of cause.

## Demo workflow

1. Replay a synthetic checkout outage
2. Open the related deployment and CI check
3. See why a same-commit match is stronger than a time-only match
4. Generate a mock investigation report and reject one suggested check
5. Replay duplicate webhook deliveries and see the timeline stay correct

## Planned features

- Replay of a synthetic outage, plus signed webhooks from an authorized GitHub test repository
- Workspace-scoped timeline with stable ordering, source IDs and provenance
- Correlations by repository, commit SHA, deployment and time window
- Mock investigator by default, with validation that every cited evidence ID belongs to the incident
- Review decisions on suggested checks, with an audit trail
- Search, evidence comparison and keyboard-accessible review

## Tech stack

| Layer | Technology |
|---|---|
| Frontend | Next.js, TypeScript |
| API | Fastify |
| Database | PostgreSQL, Prisma |
| Queue | Redis, BullMQ |
| Local environment | Docker Compose |
| Testing | Vitest, Playwright |

## Architecture

```mermaid
flowchart LR
  Source[Webhook or local replay] --> Delivery[(Durable delivery record)]
  Delivery --> Worker[Background normalization]
  Worker --> Timeline[Incident timeline]
  Timeline --> Corr[Correlation]
  Corr --> Report[Optional AI report]
```

**Core entities:** Workspace, RepositoryConnection, WebhookDelivery, NormalizedEvent, Incident, CorrelationRun, InvestigationRun, ReviewStep, AuditEntry.

## Design rules

- Webhook signatures are verified, and duplicate deliveries produce exactly one event.
- Accepted work is never lost, even if the queue fails after the database commit (outbox pattern).
- Every report cites evidence IDs that belong to the incident; unknown IDs are rejected.
- Correlations are labeled by strength and never claimed as cause.
- SignalTrail never runs production actions.
- Viewers can't write, and workspaces can't read each other's records.

## Roadmap

| Week | Focus | Status |
|---|---|---|
| Week 1 | **W01-01 + CI** — Bootstrap TypeScript workspace with Compose stack, add synthetic event fixtures and contract test | ✅ Done |
| Week 2 | **Storage & webhooks** — Add workspaces, memberships and repositories, store events, verify webhook signatures, deduplicate deliveries, normalize events in a worker | ✅ Done |
| Week 3 | **Incidents & rules** — Add incident API, paginate incident timelines, add evidence view, match deploys by exact SHA, add time-window rules with provenance | ✅ Done |
| Week 4 | **Investigator & review** — Add mock investigator with bounded evidence, validate citations, add review decisions and permissions, record review history | ✅ Done |
| Week 5 | **Search & reliability** — Add incident search, add outbox with bounded retries, recover failed jobs | ✅ Done |
| Week 6 | **Release** — Add traces and ingest metrics, add benchmarks and tenant-isolation tests, package containers and write runbooks, add end-to-end tests, demo assets and release notes | ✅ Done |

## Getting started

Prerequisites: Node.js 20 (see `.nvmrc`), pnpm 9 and Docker with Compose.

```bash
cp .env.example .env
pnpm install
pnpm deps:up      # PostgreSQL 16 and Redis 7 on 127.0.0.1
set -a; . ./.env; set +a   # export DATABASE_URL for Prisma
pnpm db:deploy    # apply database migrations
pnpm db:seed      # two synthetic workspaces; prints an API token per demo user and a demo webhook secret
pnpm typecheck
pnpm test
pnpm fixtures:validate   # check every synthetic event fixture
pnpm dev          # web on :3000, API on :4000 (GET /health)
pnpm worker       # normalization worker (separate terminal)
```

The API authenticates with `Authorization: Bearer <token>`. Workspace roles are `viewer` (read), `maintainer` (also connect repositories) and `owner` (also manage members); a workspace always keeps at least one owner. Requests for a workspace you are not a member of get the same 404 as an unknown workspace.

| Endpoint | Role |
|---|---|
| `GET/POST /v1/workspaces` | any signed-in user (the creator becomes owner) |
| `GET /v1/workspaces/:id`, `GET …/members`, `GET …/repositories[/:repoId]` | viewer |
| `GET …/events[/:eventId]` (timeline order; `limit`, `cursor`, `kind`, `commitSha`, `repositoryId`) | viewer |
| `POST …/repositories`, `DELETE …/repositories/:repoId` | maintainer |
| `POST …/events` (up to 500 replayed fixture events) | maintainer |
| `POST …/repositories/:repoId/webhook-secret` (set or rotate; the secret is returned only here) | maintainer |
| `POST /v1/webhooks/github/:repoId` | none — the `X-Hub-Signature-256` signature is the credential |
| `GET …/repositories/:repoId/webhook-deliveries` (newest first, `limit`, `cursor`; processing status, no payloads) | viewer |
| `GET …/incidents[/:incidentId]` (newest start first; `limit`, `cursor`, `status`, `severity`, `repositoryId`; `q` searches literally and case-insensitively (non-ASCII letters follow the database locale) in the title and summary or equals the incident ID, ≤ 100 characters, blank = no search; `commitSha` keeps incidents whose evidence window holds an event of a covered repository on exactly that commit) | viewer |
| `GET …/incidents/:incidentId/timeline` (events from the covered repositories inside the evidence window, timeline order; `limit`, `cursor`, `kind`, `repositoryId`) | viewer |
| `GET …/incidents/:incidentId/correlations` (exact-SHA rule: each deployment in the evidence window with the merged PRs, check runs and other deployments of the same repository and commit, the event IDs it cites, a plain-language explanation and a count of same-commit events outside the window; then the time-window rule: each deployment that started at most 60 minutes before the incident, with the alerts that fired within 60 minutes after it, labelled `time_only`; strongest first, never a claim of cause) | viewer |
| `POST …/incidents/:incidentId/investigations` (runs the mock investigator over a bounded evidence pack: at most 40 events, chosen by exact-commit evidence, then failed checks/deployments and severe alerts, then time-only evidence, then closeness to the start, each with its reasons and a count of what was left out; the report separates observations, correlations and one hypothesis, cites only event IDs from the pack and suggests read-only checks; every report is validated before it is stored — a citation outside the pack (unknown, foreign or left-out event), a finding or check without a citation, a correlation finding not backed by one pack correlation, or a malformed report gives 502 `invalid_investigation_report` with the issues and stores nothing; the same incident version and evidence give back the stored run with `reused: true`) | maintainer |
| `GET …/incidents/:incidentId/investigations` (newest first, `limit` ≤ 50, summary and counts) · `GET …/investigations/:runId` (evidence pack, digest, report and the review state of its suggested checks) | viewer |
| `POST …/investigations/:runId/checks/:checkId/decision` (`{decision: "accepted" \| "rejected", note}`; a rejection needs a note, ≤ 1,000 characters; one decision per check and it is final: the same decision by the same person again → 200 `replayed: true`, anything else → 409 `check_already_reviewed` with the recorded decision; only runs made for the incident's current version can be reviewed, else 409 `investigation_outdated`; accepting records that a person will do the check — SignalTrail runs nothing) | maintainer |
| `GET …/investigations/:runId/reviews` (each suggested check with its decision or `null` while pending, who decided and when, counts) | viewer |
| `GET …/incidents/:incidentId/audit` (the incident's review history, newest first: `investigation.created` with the incident version, investigator, evidence digest and suggested checks; `review.accepted` / `review.rejected` with the decision ID and note, written in the same transaction as the run or decision; `review.refused` for an attempt refused as `check_already_reviewed` or `investigation_outdated`, with what was attempted — replays and invalid requests add nothing; `limit` ≤ 100, `cursor`, `action`, `investigationRunId`; entries are append-only in the database) | viewer |
| `GET …/failed-jobs` (failed webhook deliveries and failed outbox messages, oldest first, with their last error and requeue history; `limit` ≤ 100 per kind, `truncated` says whether a list was cut; outbox payloads are not shown) | viewer |
| `POST …/webhook-deliveries/:recordId/requeue`, `POST …/outbox-messages/:messageId/requeue` (puts a failed job back in the queue with a fresh retry budget; anything not failed → 409 `job_not_failed` with its status, after 20 requeues → 409 `requeue_limit_reached`) | maintainer |
| `POST …/incidents`, `PATCH …/incidents/:incidentId` (body carries the `version` you read) | maintainer |
| `POST …/members`, `PATCH/DELETE …/members/:userId` | owner |

Stored events follow the contract in `packages/contracts` and are append-only. An event is identified by its ID and by its source object (source, kind and source ID), so sending it again returns `duplicate`, and reusing either with different content returns `conflict` and keeps the stored event. Over HTTP only replayed fixture events from connected repositories are accepted; GitHub events will arrive through signed webhooks. A repository that has events cannot be disconnected. `pnpm db:seed` stores the `checkout-outage` fixture in `ws_demo`.

To receive GitHub webhooks for a connected repository, set its secret, then add a webhook in the GitHub repository with the returned path on your API's public URL, content type `application/json` and that secret. Each delivery's HMAC-SHA256 signature is checked against the exact request bytes before anything else is read; a missing or wrong signature, an unknown repository and a repository without a secret all get the same `401 invalid_signature`. A signed payload for a different repository is refused with `422 repository_mismatch`, and rotating the secret stops the old one at once. `ping` answers `200` and is not stored. Every other verified delivery is stored before the receiver answers — the exact signed bytes, their SHA-256, the event and action — keyed by repository and `X-GitHub-Delivery`, which GitHub keeps when it redelivers. A new delivery answers `202 accepted`; a redelivery of the same bytes answers `200 duplicate` and only raises its receive count, even when many copies arrive at once; the same delivery ID with a different event or payload answers `409 delivery_conflict` and the first one is kept. Stored deliveries never change apart from those counters and their processing status, and a repository with deliveries cannot be disconnected.

The normalization worker (`pnpm worker`, or `pnpm --filter @signaltrail/api worker:once` to settle what is due and exit) turns stored deliveries into timeline events. The delivery table is its queue: a delivery waits as `pending` while the worker is down, and several workers can run at once because each claims a delivery with `FOR UPDATE SKIP LOCKED`. The event and the delivery's final status are written in one transaction. Merged pull requests (`pull_request` closed + merged), completed check runs and created deployment statuses become `pull_request.merged`, `check_run.completed` and `deployment.status` events; their IDs come from GitHub's object IDs (`evt_gh_check_<id>`, …) and their provenance names the delivery record. Each delivery ends as `normalized`, `duplicate` (another delivery already recorded the same object, so it still produces one event), `ignored` (another action or event type, with the reason) or `failed` (the payload does not fit the contract, with the reason). An attempt that throws stores nothing and is retried with backoff; after five attempts the delivery is marked `failed`. The delivery list shows each delivery's `processing` status, attempts, note and event ID.

Every newly recorded event also writes an outbox message (`timeline.event_recorded`: event ID, kind, repository, commit SHA, time) in the same transaction, so a crash or an unreachable queue after the commit cannot lose it; duplicates write nothing. After each round of deliveries the worker relays due messages to `OUTBOX_PUBLISH_URL` (POST JSON, `Idempotency-Key` = message ID, optional `OUTBOX_PUBLISH_TOKEN` as a bearer token, `OUTBOX_PUBLISH_TIMEOUT_MS`), or prints them as JSON lines when no URL is set. Only a 2xx answer counts as published. Each claim holds a lease (`OUTBOX_LEASE_MS`, default 60 s) so several workers never send the same message at once; a publish error puts the message back with backoff (2, 4, 8 … seconds, at most 10 minutes) until it has had `OUTBOX_MAX_ATTEMPTS` (default 8, at most 100) attempts, then it is marked `failed` with the last error and the rest of the queue keeps moving. Delivery is at least once: a worker that dies after publishing but before recording it leaves an expired lease, and the message is sent again with the same ID, so consumers should drop IDs they have already seen.

Both processes trace with W3C Trace Context. The API joins a well-formed incoming `traceparent` (anything malformed starts a new trace), answers with its own span in `traceresponse` and puts `traceId`/`spanId` on its request log lines; replay ingest (`events.store`) and webhook receipt (`webhook.receive`) are child spans of the request. The worker writes one `delivery.process` span per settled delivery and one `outbox.relay` span per relay round with an `outbox.publish` child per message, whose context goes to the consumer as `traceparent`. With `TRACE_EXPORT=log` spans are printed as JSON lines (default `none` drops them); they carry IDs, counts and outcomes, never payloads, titles, tokens or secrets. Metrics are in the Prometheus text format at `GET /metrics` on the API — served only when `METRICS_TOKEN` (at least 16 characters) is set and sent as a bearer token — and, for the polling worker, on `WORKER_METRICS_PORT` (`WORKER_METRICS_HOST`, default 127.0.0.1) with the same token: request duration by method, route pattern and status class; webhook requests by event and outcome (`accepted`, `duplicate`, `conflict`, `pong`, `invalid_signature`, `invalid_webhook`, `repository_mismatch`, `error`; the event name only once the signature holds) and stored bytes; events offered for storage by path (`api`, `worker`) and outcome; replay batch sizes; delivery processing outcomes and receipt-to-settled lag; outbox publish outcomes. Every label has a fixed list of values, so no workspace, repository or user ID ever appears in metrics. Each process keeps its own counters in memory, starting at zero when it starts.

Failed jobs are recovered by hand once their cause is fixed (a consumer that was down too long, a normalizer bug). `GET …/failed-jobs` lists what failed, and a maintainer requeues one delivery or message at a time. A requeue keeps the attempt count (it only moves forwards), starts a new retry budget from there and records how often, when and by whom; the row is locked, so concurrent requeues count once. The worker then handles the job like any pending one: a requeued delivery whose object was recorded meanwhile settles as `duplicate`, and a requeued message is published again with its own ID. A job can be requeued at most 20 times, which also bounds its total attempts. In the database only the requeue step may move a failed job back to `pending`; every other settled outcome stays final.

An incident has a title, an optional summary, a severity (`sev1`–`sev4`), a start time, the connected repositories it covers and a lookback (default 240 minutes, at most 7 days). Its `evidenceWindow` runs from the lookback before the start until it is resolved (open-ended until then); the events of its repositories in that window are its candidate evidence. Status moves `open → mitigated | resolved`, `mitigated → open | resolved` and `resolved → open`; `mitigatedAt` and `resolvedAt` follow the status, and each incident lists its `allowedStatuses`. Every change sends the `version` it read and bumps it by one: an outdated version answers `409 stale_version` with the stored incident, a move the lifecycle does not allow answers `409 invalid_transition`, and a request that changes nothing answers `changed: false` without a new version. Repositories from another workspace are refused with `422 invalid_incident`, and a repository an incident covers cannot be disconnected. `pnpm db:seed` creates `inc_demo_checkout_outage` in `ws_demo` for the replayed outage.

The web app (`apps/web`) renders on the server and reads the API with `SIGNALTRAIL_API_URL` and `SIGNALTRAIL_API_TOKEN` (one of the seed tokens), so the token never reaches the browser. It lists the token's workspaces, each workspace's incidents (text search, commit search, status and severity filters, newest start first) and an evidence page per incident: the incident's facts and evidence window, its correlations in two separate groups ("Exact commit matches" and "Time-only associations", each with the rule version and the cited evidence IDs), then its timeline in order with each event's UTC time, its offset to the start, what happened, repository and short commit SHA, evidence ID and provenance (source, delivery, synthetic fixture). A divider marks the incident start, failed checks, failed deployments and alerts are labelled "Adverse", and kind and repository filters and page cursors live in the URL. If the incident changes while you page through its evidence, the next page says so, because its window may have moved. With the seed loaded, open `/workspaces/ws_demo/incidents/inc_demo_checkout_outage` to walk the synthetic checkout outage without any GitHub credentials.

The pages work with the keyboard alone: a skip link leads to the main content, every short commit SHA is a link to the incidents with that commit (its full SHA is in the link text for screen readers), cited evidence IDs jump to their timeline row when it is on the page, and status changes (empty results, stale page links, a changed incident) are announced. `pnpm --filter @signaltrail/web test` renders every page state in jsdom and runs axe-core (WCAG 2.1 A/AA and best practices) plus keyboard checks on it; colour contrast is checked on the palette in `globals.css`, since jsdom has no layout.

`pnpm --filter @signaltrail/api bench` loads a seeded synthetic history (10,171 events by default) through the API and times ingest, redelivery, webhooks and the worker, timeline paging, correlations, investigations and search, in memory or on PostgreSQL with `BENCH_DATABASE_URL`; the same seed always produces the same data set (checked by a digest in the output). `apps/api/src/routes/tenant-isolation.test.ts` probes every workspace route with another workspace's real IDs and checks that nothing is read or written. Method, results and findings: [docs/benchmarks.md](docs/benchmarks.md).

### Demo, end-to-end tests and release notes

[docs/demo.md](docs/demo.md) walks through both release demos by hand with `curl`: replay the checkout outage, open its deployment and failed check, compare the exact-commit match with the time-only association, reject a suggested check of a mock report, then send a signed webhook several times and see one event. `pnpm e2e` (with `DATABASE_URL` pointing at a database of its own) builds everything and runs the same steps against the built API, worker and web app; CI runs it twice on one database. Details: [e2e/README.md](e2e/README.md). What this release contains and its known limits: [CHANGELOG.md](CHANGELOG.md).

### Containers

The root `Dockerfile` builds two images: `api` (the API by default; the same image runs the worker, the migrations and the demo seed) and `web` (the Next.js standalone server). `pnpm app:up` builds them and starts PostgreSQL, a one-off `migrate` container (migrations, then the synthetic demo data unless `SIGNALTRAIL_SEED_DEMO=0`), the API on 127.0.0.1:4000, the worker and the web app on 127.0.0.1:3000; `docker compose logs migrate` shows the demo tokens. Both images run as a non-root user and have a `GET /health` health check. Configuration, start order and upgrades: [docs/operations/deployment.md](docs/operations/deployment.md); failed jobs, a stuck worker, failed migrations, backups and leaked credentials: [docs/operations/recovery.md](docs/operations/recovery.md).

CI (`.github/workflows/ci.yml`) runs the same steps on every push to `main` and every pull request: a frozen-lockfile install, typecheck, tests, fixture validation and build, a job that starts the Compose stack and checks PostgreSQL and Redis respond, an `e2e` job that runs the end-to-end walkthrough twice on PostgreSQL, and a `containers` job that builds both images, starts the `app` profile and checks health, the demo incident page, a one-off worker run and that a second migrate + seed run stores nothing new.

### Layout

| Path | Purpose |
|---|---|
| `apps/web` | Next.js UI: workspaces, incidents and the incident evidence view |
| `apps/api` | Fastify API and the normalization worker (`src/worker.ts`); both use the same Prisma schema |
| `packages/contracts` | Normalized event contract (Zod), stable timeline ordering and the synthetic `checkout-outage` fixture |
| `e2e` | End-to-end walkthrough of the release demos against the built apps and PostgreSQL (`pnpm e2e`) |
