# Demo: checkout outage and duplicate deliveries

This walks a new reviewer through the two release demos with nothing but the synthetic fixture, `curl`, `openssl` and Node: no GitHub account or paid service. The same steps run automatically in `pnpm e2e` ([e2e/README.md](../e2e/README.md)).

## Start the stack

Either the containers:

```bash
cp .env.example .env
pnpm app:up
docker compose logs migrate        # demo tokens and the demo webhook secret
WORKER="docker compose --profile app run --rm worker node dist/worker.js --once"
```

or a development setup (see the README's Getting started):

```bash
pnpm deps:up && set -a && . ./.env && set +a
pnpm db:deploy && pnpm db:seed     # prints the tokens and the webhook secret
pnpm --filter @signaltrail/api dev # API on :4000
WORKER="pnpm --filter @signaltrail/api worker:once"
```

Copy the values the seed printed (every seed run replaces them):

```bash
API=http://127.0.0.1:4000
MAINTAINER=stk_…   # marco.maintainer@example.test
VIEWER=stk_…       # vera.viewer@example.test
SECRET=whsec_…     # the secret printed for repo_demo_checkout
WS=$API/v1/workspaces/ws_demo
```

## Demo 1: the checkout outage

**Replay the outage.** The seed already stored the `checkout-outage` fixture, so replaying it again stores nothing new: every event is recognised by its ID and its source object.

```bash
node -e 'const f = require("./packages/contracts/fixtures/checkout-outage.json"); process.stdout.write(JSON.stringify({ events: f.events }))' \
  | curl -sS -X POST "$WS/events" -H "authorization: Bearer $MAINTAINER" -H 'content-type: application/json' --data-binary @-
# {"data":{"created":0,"duplicate":8,"conflict":0,…}}
```

**Read the timeline** of the seeded incident: eight events from 14:02 to 14:23 UTC on 2026-03-10, in a stable order.

```bash
curl -sS "$WS/incidents/inc_demo_checkout_outage/timeline" -H "authorization: Bearer $VIEWER"
```

**Open the deployment and the failed CI check.** Both ran commit `3f9c2a7…`:

```bash
curl -sS "$WS/events/evt_deploy_88_success" -H "authorization: Bearer $VIEWER"
curl -sS "$WS/events/evt_check_9002_integration" -H "authorization: Bearer $VIEWER"   # conclusion: failure
```

**Compare the correlations.**

```bash
curl -sS "$WS/incidents/inc_demo_checkout_outage/correlations" -H "authorization: Bearer $VIEWER"
```

The answer lists four correlations, strongest first. The two `strength: "exact_commit"` entries link each deployment to events on exactly its commit: `deployment-88` of checkout-service shipped the commit whose pull request (#412) was merged and whose integration check failed; `deployment-7` of storefront-docs shipped the commit of docs pull request #57. The two `strength: "time_only"` entries link each of those deployments to the checkout alert, because both started less than 60 minutes before it; nothing but the clock connects them. Time alone cannot tell the checkout deploy from the docs deploy, while the exact match shows that only the checkout deploy carried a failing check. A same-commit match says the deployed code is the code a failing check ran on, which is a fact about the change. Being close in time says only that two things happened near each other, and during a busy release many unrelated things do. Neither is presented as the cause (see `caveat`).

**Generate a mock report and reject a suggested check.** Investigations are made per incident version and evidence, and a review decision is final, so use an incident of your own for this step:

```bash
INC=$(curl -sS -X POST "$WS/incidents" -H "authorization: Bearer $MAINTAINER" -H 'content-type: application/json' \
  -d '{"title":"Checkout errors (demo run)","severity":"sev2","startedAt":"2026-03-10T14:23:10Z","lookbackMinutes":60,"repositoryIds":["repo_demo_checkout","repo_demo_docs"]}' \
  | node -e 'process.stdin.on("data", (d) => console.log(JSON.parse(d).data.id))')
curl -sS -X POST "$WS/incidents/$INC/investigations" -H "authorization: Bearer $MAINTAINER"
```

The report separates observations, correlations and one hypothesis; every finding cites event IDs from the evidence pack, and suggested checks are read-only. Take a `suggestedChecks[].id` and the run `id` from the answer, then reject the check (a rejection needs a note):

```bash
curl -sS -X POST "$WS/incidents/$INC/investigations/<runId>/checks/<checkId>/decision" \
  -H "authorization: Bearer $MAINTAINER" -H 'content-type: application/json' \
  -d '{"decision":"rejected","note":"Already confirmed in the gateway dashboard."}'
curl -sS "$WS/incidents/$INC/audit" -H "authorization: Bearer $VIEWER"
```

Deciding the same check differently afterwards answers `409 check_already_reviewed` and is recorded in the audit as `review.refused`.

In the browser, `http://127.0.0.1:3000/workspaces/ws_demo/incidents/inc_demo_checkout_outage` shows the same evidence: "Exact commit matches" and "Time-only associations" as separate groups, then the timeline with the incident start, adverse events and each event's provenance. The web app needs `SIGNALTRAIL_API_TOKEN` set to one of the seed tokens ([operations/deployment.md](operations/deployment.md)).

## Demo 2: duplicate webhook deliveries

Send a signed GitHub `deployment_status` webhook for `acme-demo/checkout-service` the way GitHub does, then redeliver it. Pick a new status ID and commit for each try:

```bash
ID=$(date +%s)
SHA=$(openssl rand -hex 20)
BODY='{"action":"created","repository":{"full_name":"acme-demo/checkout-service","name":"checkout-service","owner":{"login":"acme-demo"}},"deployment_status":{"id":'$ID',"state":"success","environment":"staging","created_at":"2026-03-09T09:00:00Z"},"deployment":{"id":'$ID',"sha":"'$SHA'","environment":"staging"}}'
SIG=sha256=$(printf '%s' "$BODY" | openssl dgst -sha256 -hmac "$SECRET" | sed 's/^.* //')
DELIVERY=$(node -e 'console.log(crypto.randomUUID())')
send() {
  curl -sS -o /dev/null -w '%{http_code}\n' -X POST "$API/v1/webhooks/github/repo_demo_checkout" \
    -H 'content-type: application/json' -H 'x-github-event: deployment_status' \
    -H "x-github-delivery: $1" -H "x-hub-signature-256: $SIG" --data-binary "$BODY"
}
send "$DELIVERY"; send "$DELIVERY"; send "$DELIVERY"     # 202, then 200 200: one stored delivery
send "$(node -e 'console.log(crypto.randomUUID())')"     # 202: another delivery of the same deployment status
$WORKER                                                   # normalized: 1, duplicate: 1
curl -sS "$WS/events?commitSha=$SHA" -H "authorization: Bearer $VIEWER"
```

The commit has exactly one event, `evt_gh_deploy_status_<ID>`, with its delivery in `provenance`. The delivery list (`$WS/repositories/repo_demo_checkout/webhook-deliveries`) shows the first delivery `normalized` with a receive count of 3 and the second `duplicate`. Changing a byte of the body without signing again answers `401 invalid_signature`; the same delivery ID with other signed bytes answers `409 delivery_conflict` and keeps the first. The status is dated the day before the outage, so the outage timeline above does not change.

The event also left through the outbox: with no `OUTBOX_PUBLISH_URL` the worker prints it as an `outbox message` line, once.
