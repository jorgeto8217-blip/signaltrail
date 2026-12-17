# End-to-end walkthrough

`pnpm e2e` builds the workspace and walks through the release demos over HTTP: the built API (`apps/api/dist/main.js`), the built worker (`dist/worker.js --once`) and the built web app (`next start`), backed by PostgreSQL. It is not part of `pnpm test`.

```bash
export DATABASE_URL=postgresql://signaltrail:<password>@127.0.0.1:5432/signaltrail_e2e
pnpm e2e                                   # build + walkthrough
pnpm --filter @signaltrail/e2e e2e         # walkthrough only, after `pnpm build`
```

The global setup (`src/servers.ts`) applies the migrations, runs the demo seed (reading the fresh token it prints for each demo user and the webhook secret of `repo_demo_checkout`), then starts the API and the web app on free local ports; the web app reads the API as the demo viewer. Use a database of its own: the seed revokes earlier seed tokens and rotates the demo webhook secret. Every run creates its own incident, commit and GitHub IDs, so the suite can run again on the same database.

The walkthrough (`test/walkthrough.e2e.test.ts`) runs in order:

1. A missing token answers `401`; another workspace's owner gets the same `404` as for a workspace that does not exist.
2. Replaying the `checkout-outage` fixture (three times at once) stores nothing new, and the demo incident's timeline stays byte-identical; viewers can't replay.
3. The deployment and the failed integration check of the outage share commit `3f9c2a7…`.
4. Correlations list the exact-commit matches before the time-only associations, the checkout deployment cites its pull request and failed check, and every cited ID is on the timeline.
5. On a new incident, the mock investigator stores a report once (`reused` the second time); a rejection without a note is refused, a viewer is refused, a maintainer rejects a check, the same decision replays, another decision is refused and the audit shows `investigation.created`, `review.rejected`, `review.refused`.
6. A signed `deployment_status` webhook: a forged signature answers `401`; three copies of one delivery at once store one delivery (`202`, `200`, `200`); a second delivery of the same object is stored; other bytes under the first delivery ID answer `409`. One worker run normalizes one and marks one `duplicate`, the commit has exactly one event, the outbox printed it once, a second worker run has nothing to do and the outage timeline did not change.
7. The web app shows the incident list, both correlation groups, every fixture event and the commit search, and never includes the API token; an unknown incident is a `404`.

The same steps by hand, with `curl`: [docs/demo.md](../docs/demo.md).
