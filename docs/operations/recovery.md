# Recovery runbook

What to do when something goes wrong in a running SignalTrail. Commands assume the Compose stack from [deployment.md](deployment.md); with other platforms run the same commands in the matching container. `$API` is the API base URL and `$TOKEN` a token of a workspace maintainer.

## Webhook deliveries or outbox messages failed

Symptoms: events from GitHub do not appear on the timeline, or the outbox consumer misses messages. Metrics: `signaltrail_deliveries_processed_total{outcome="failed"}` and `signaltrail_outbox_messages_total{outcome="failed"}` rising.

1. List what failed, with the last error of each job:
   ```bash
   curl -H "authorization: Bearer $TOKEN" "$API/v1/workspaces/<ws>/failed-jobs"
   ```
2. Fix the cause first: deploy the normalizer fix, or bring the outbox consumer (`OUTBOX_PUBLISH_URL`) back.
3. Requeue one job at a time (maintainer):
   ```bash
   curl -X POST -H "authorization: Bearer $TOKEN" "$API/v1/workspaces/<ws>/webhook-deliveries/<recordId>/requeue"
   curl -X POST -H "authorization: Bearer $TOKEN" "$API/v1/workspaces/<ws>/outbox-messages/<messageId>/requeue"
   ```
   `409 job_not_failed` means it is no longer failed; `409 requeue_limit_reached` means it was requeued 20 times already — leave it and investigate the payload.
4. The worker picks requeued jobs up on its next round. A delivery whose object was recorded meanwhile settles as `duplicate`; an outbox message is sent again with the same ID (consumers drop IDs they have seen).

Deliveries and messages that are merely `pending` need nothing: they wait while the worker is down and are processed when it is back. A worker that died mid-message leaves a lease that expires after `OUTBOX_LEASE_MS`; another round sends the message again.

## The worker is down or stuck

1. `docker compose logs --tail 50 worker`. A stopped worker logs `worker stopped`; a crash shows the error class.
2. Restart it: `docker compose --profile app restart worker`. Nothing is lost: the queues are database rows.
3. To settle everything that is due once and exit (for example after a long outage), run a one-off worker:
   ```bash
   docker compose --profile app run --rm worker node dist/worker.js --once
   ```

## The API answers 5xx or is unreachable

1. `docker compose ps` — is `api` healthy? `docker compose logs --tail 100 api`; every request line carries a `traceId`.
2. If the logs show database errors, check PostgreSQL (`docker compose exec postgres pg_isready`). The API health check does not touch the database, so a healthy container can still fail requests.
3. Restart: `docker compose --profile app restart api`. Requests are independent and writes are transactional, so a restart loses nothing that was acknowledged.

## A migration failed

`prisma migrate deploy` runs each migration in a transaction where PostgreSQL allows it and records it in `_prisma_migrations`.

1. Read the error in the `migrate` log. Leave the old API and worker running — they work against the schema they were built for.
2. Fix the cause (for example a constraint that existing rows break), then mark the failed migration as rolled back and deploy again:
   ```bash
   docker compose --profile app run --rm migrate node_modules/.bin/prisma migrate resolve --rolled-back <migration_name>
   docker compose --profile app run --rm migrate
   ```
3. If part of a migration did apply (statements PostgreSQL cannot run in a transaction), undo that part by hand first, or restore the backup taken before the upgrade.

## Back up and restore the database

All state is in PostgreSQL: events, webhook deliveries (with the exact signed bytes), incidents, investigations, reviews, audit history, outbox and hashed API tokens.

```bash
# Back up (custom format, compressed)
docker compose exec -T postgres pg_dump -U signaltrail -d signaltrail -Fc > signaltrail-$(date -u +%Y%m%dT%H%M%SZ).dump

# Restore into an empty database, then apply any newer migrations
docker compose --profile app stop api worker web
docker compose exec -T postgres dropdb -U signaltrail signaltrail
docker compose exec -T postgres createdb -U signaltrail signaltrail
docker compose exec -T postgres pg_restore -U signaltrail -d signaltrail --no-owner < signaltrail-<time>.dump
docker compose --profile app run --rm -e SIGNALTRAIL_SEED_DEMO=0 migrate
docker compose --profile app start api worker web
```

Restore with `SIGNALTRAIL_SEED_DEMO=0` so the demo seed does not write into restored data. Append-only tables (events, audit entries, investigation runs, review decisions) refuse updates and deletes through triggers; `pg_restore` only inserts, so it is not affected.

## A token or secret leaked

- **API token:** tokens are stored only as SHA-256 hashes. There is no revocation endpoint yet; revoke it in the database by the user (this signs out every token of that user):
  ```sql
  UPDATE api_tokens SET revoked_at = now() WHERE user_id = '<user id>' AND revoked_at IS NULL;
  ```
  Revoked tokens get `401` on the next request. Demo seed tokens are revoked by running the seed again.
- **Webhook secret:** rotate it (`POST …/repositories/<repoId>/webhook-secret`, maintainer) and paste the new secret into the GitHub webhook settings. The old secret stops working at once, so deliveries sent in between fail with `401 invalid_signature`; redeliver them from GitHub after updating the secret.
- **`METRICS_TOKEN` / `OUTBOX_PUBLISH_TOKEN`:** change the environment variable and restart the API and worker (and the outbox consumer for the publish token).
