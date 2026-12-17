# Benchmarks and tenant-isolation tests

## API benchmark

`apps/api/src/bench/run.ts` builds the API in-process (Fastify `inject`, no network), loads a synthetic history through the public routes and times each step. It prints one JSON document.

```bash
pnpm --filter @signaltrail/api bench                       # in-memory store
BENCH_DATABASE_URL=postgresql://… pnpm --filter @signaltrail/api bench   # PostgreSQL, after `pnpm db:deploy`
pnpm --filter @signaltrail/api bench --commits 200 --seed 7 --rounds 5 --webhooks 50
```

Each run creates its own benchmark user, token and workspace, so it can run again on the same database. Nothing else in the database is read or changed.

### What it measures

| Step | Work |
|---|---|
| `ingestBatch` | `--commits` synthetic commits (default 2,000 → 10,171 events) stored through `POST …/events` in batches of 500; every event must come back `created` |
| `redeliveryBatch` | the same batches again; every event must come back `duplicate` |
| `webhookReceive` | `--webhooks` signed `deployment_status` deliveries (default 300), each must answer `202` |
| `workerDrain` | one `drainDeliveries` pass over those deliveries; every one must end `normalized` |
| `timelinePage` | the full timeline of an incident whose window holds the last tenth of the history, 200 events per page |
| `correlations` | `GET …/correlations` for that incident, `--rounds` times (default 20) |
| `investigationFirst`, `investigationReused` | the first mock investigation, then `--rounds` requests that get the stored run back |
| `incidentSearch`, `eventListPage` | `GET …/incidents?q=checkout`, `GET …/events?limit=200&kind=deployment.status` |

### Reproducing the data

The history comes from `src/bench/synthetic.ts`: a seeded PRNG (mulberry32) picks the repository, check conclusions, deployment outcomes and alerts; IDs, SHAs and times are derived from the seed and the commit number. Per commit there is a merged PR, two check runs, an in-progress and a final deployment status, and about one alert in twelve. Every event is a replayed fixture row (`fixture: "bench-synthetic"`).

`dataset.digest` is the SHA-256 of the generated events with the workspace ID blanked. The same `--commits` and `--seed` always give the same digest (default: `26b03790a775…345a`), and `timelineEvents` and `correlationCount` are fixed by the data too. Timings are what varies between machines and runs; the work does not.

Percentiles are nearest-rank, in milliseconds. Throughput is events divided by the summed request time.

### Results (2026-12-17)

One machine, 4 vCPUs (AMD Ryzen 9 5950X host), Node 22.23.5, PostgreSQL 17 (embedded build, default settings) on the same host. Defaults: 2,000 commits, seed 1, 20 rounds, 300 webhooks. Two runs per store; ranges show both.

| Step | Memory p50 / p95 | PostgreSQL p50 / p95 |
|---|---|---|
| replay ingest, 500-event batch | 29 / 45 ms (≈15,400 events/s) | 931–1,046 / 1,082–1,326 ms (455–521 events/s) |
| redelivery, 500-event batch | 14–17 / 17–20 ms | 646–672 / 749–768 ms (728–755 events/s) |
| webhook receive | 0.3–0.4 / 0.4–0.5 ms | 1.9 / 2.7–3.0 ms |
| worker drain | ≈6,500–7,000 deliveries/s | 297–312 deliveries/s |
| timeline page (200 events, 1,112 total) | 7.5–9.0 / 9.4–11.8 ms | 10.8–11.6 / 14.8–15.6 ms |
| correlations (240 results) | 99–108 / 111–125 ms | 125–144 / 136–165 ms |
| first investigation | 168–199 ms | 159–210 ms |
| reused investigation | 158–159 / 182–185 ms | 149–160 / 164–176 ms |
| incident search | 0.2–0.3 / 0.5 ms | 2.0 / 3.3–3.6 ms |
| event list page (200) | 6.7–7.0 / 8.5–10.7 ms | 8.2–8.4 / 9.5–11.1 ms |

### What the numbers say

- **Replay ingest on PostgreSQL is ≈2 ms per event.** Each event is checked, inserted and given its outbox message one at a time, so a full 500-event batch takes about a second. That is fine for fixtures and for webhook traffic (one event per delivery), not for bulk backfills; a set-based insert per batch would be the next step if that matters.
- **A reused investigation costs as much as a new one.** The evidence pack (and the correlations inside it) is rebuilt before the stored run is found by its digest, so the reuse saves storage, not time. Correlations dominate both.
- **Correlations take ≈0.1 s for 240 deployments** and grow with the deployments in the window; the rule caps them at 500 statuses and reports `truncated`.
- Timeline paging, search and webhook receipt stay in single-digit milliseconds at this size.

## Tenant-isolation tests

`apps/api/src/routes/tenant-isolation.test.ts` checks workspace isolation route by route instead of by example:

- **Route inventory.** `routeInventory(app)` (in `server.ts`) lists every route Fastify registered. Each must have an access rule in the test (`public`, `signed`, `user` or `workspace`), and every listed rule must still exist, so a new route fails until someone decides how it is reached.
- **Non-members.** Two workspaces are filled with one record of every kind (members, repositories with a webhook secret, events, an incident, an investigation run with a review, a failed webhook delivery and a failed outbox message). For each of the 29 workspace routes, a user of the other workspace sends a valid-shaped request with the victim's real IDs; the answer must be byte-identical to the answer for a workspace that does not exist (`404 workspace_not_found`), and the whole store must be unchanged afterwards.
- **Foreign IDs under your own workspace.** An owner puts the other workspace's repository, event, incident, run, delivery and outbox IDs under their own workspace's paths: every route answers `404 *_not_found`, the response never contains the other workspace's IDs or titles, and nothing changes. Members of another workspace cannot be changed or removed through your own.
- **Bodies and filters.** Another workspace's repository in an incident or event body is refused with `422`; as a list filter it finds nothing (or `400` where the filter must be covered); searches never match the other workspace's incidents.
- **Lists and webhooks.** Workspace and failed-job lists show only the caller's records, and a webhook signed with one workspace's secret is refused for the other workspace's repository.

The tests run on the in-memory store, which implements the same lookups as the Prisma store (every query is keyed by workspace). Breaking either side — an incident lookup that ignores the workspace, or a membership check skipped for reads — makes them fail.
