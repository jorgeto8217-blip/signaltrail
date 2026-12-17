# Release notes

## 0.1.0 — 2026-12-17

First release: one incident timeline from replayed fixtures and signed GitHub webhooks, rule-based correlations, a mock investigator with validated citations, reviewed checks with an audit trail, and the operations work to run it. Everything below runs on synthetic data without external credentials. A new reviewer can reproduce the outage and duplicate-delivery demos with [docs/demo.md](docs/demo.md), or run them with `pnpm e2e`.

### Timeline and webhooks

- Workspaces with viewer, maintainer and owner roles, hashed bearer tokens, and a last owner that can't be removed. Requests for another workspace answer exactly like a missing one.
- Append-only normalized events with a stable timeline order and keyset paging. A replayed event is recognised by its ID and source object: the same content is a `duplicate`, other content a `conflict` that keeps the first.
- GitHub webhooks verified with HMAC-SHA256 over the exact bytes, per-repository secrets that can be rotated, and each delivery stored before the answer. Redeliveries only raise a receive count.
- A worker normalizes stored deliveries (merged pull requests, completed check runs, deployment statuses) with `FOR UPDATE SKIP LOCKED`, retries with backoff and marks a delivery `failed` after five attempts.

### Incidents and evidence

- Incidents with severity, status lifecycle, optimistic versions and an evidence window (lookback before the start, open until resolved).
- The `exact_sha` rule links each deployment to merged pull requests, check runs and other deployments on exactly its commit. The `time_window` rule links deployments to alerts that fired soon after, labelled `time_only`. Neither is presented as a cause.
- A server-rendered evidence page with both correlation groups, the timeline, provenance and adverse labels, usable with the keyboard alone and checked with axe-core.
- Incident search by text, ID or commit.

### Investigations and review

- A deterministic mock investigator over a bounded evidence pack (at most 40 events, chosen and ordered by stated reasons), stored once per incident version and evidence digest.
- Every report is validated before it is stored: a citation outside the pack, a finding without a citation or an unsupported correlation finding is refused with `502 invalid_investigation_report`.
- One final decision per suggested check (a rejection needs a note) and an append-only audit history that also records refused attempts.

### Reliability and operations

- A transactional outbox for every new event, relayed with leases, bounded retries and at-least-once delivery (`Idempotency-Key` = message ID).
- Failed deliveries and outbox messages can be listed and requeued by maintainers, at most 20 times each.
- W3C trace context across API and worker, and Prometheus metrics behind a token with fixed label values only.
- Seeded benchmarks ([docs/benchmarks.md](docs/benchmarks.md)) and a tenant-isolation suite over every workspace route.
- `api` and `web` container images, a Compose `app` profile, deployment and recovery runbooks ([docs/operations](docs/operations)).
- An end-to-end walkthrough of both demos against PostgreSQL (`pnpm e2e`, CI job `e2e`).

### Known limits

- Only the mock investigator exists; no hosted model is called.
- Redis runs in Compose but nothing uses it yet: the worker's queues are PostgreSQL tables.
- The web app is read-only and reads the API with one server-side token; there is no sign-in.
- Replay ingest on PostgreSQL is about 2 ms per event, and a reused investigation still rebuilds its evidence pack ([docs/benchmarks.md](docs/benchmarks.md)).
- Docker images and the CI workflows were checked by replaying their steps outside Docker; the GitHub Actions runs themselves have not been observed yet.
