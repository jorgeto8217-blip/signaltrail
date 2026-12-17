import { randomBytes, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { beforeAll, describe, expect, inject, it } from "vitest";
import { apiClient, page, type Json } from "../src/client.js";
import { runWorkerOnce } from "../src/worker.js";

/**
 * A new reviewer's walk through the two demos of the release, in order, over
 * HTTP against the built API, the built worker and `next start`, backed by
 * PostgreSQL: replay the synthetic checkout outage, read its deployment and
 * failed CI check, compare the exact-commit match with the time-only one, run
 * the mock investigator and reject a suggested check, then send duplicate
 * webhook deliveries and see the timeline keep one event. Each run creates its
 * own incident, commit and GitHub IDs, so the suite can run again on the same
 * database.
 */

const WS = "ws_demo";
const DEMO_INCIDENT = "inc_demo_checkout_outage";
const CHECKOUT_REPO = "repo_demo_checkout";
const DOCS_REPO = "repo_demo_docs";
const DEMO_SHA = "3f9c2a7e1b4d8c06a5e2f7b9d1c3e4a6b8f0d2c1";
const FIXTURE_EVENT_IDS = [
  "evt_pr_412_merged",
  "evt_pr_57_merged",
  "evt_check_9001_unit",
  "evt_check_9002_integration",
  "evt_deploy_7_docs_success",
  "evt_deploy_88_in_progress",
  "evt_deploy_88_success",
  "evt_alert_checkout_5xx",
];

const fixture = JSON.parse(
  readFileSync(new URL("../../packages/contracts/fixtures/checkout-outage.json", import.meta.url), "utf8"),
) as { events: Json[] };

/** Unique per run: a commit and GitHub object IDs nobody else uses. */
const runSha = randomBytes(20).toString("hex");
const statusId = Date.now() * 100 + Math.floor(Math.random() * 100);

describe("SignalTrail end to end", () => {
  const api = apiClient(inject("apiUrl"));
  const webUrl = inject("webUrl");
  const tokens = inject("tokens");
  const secret = inject("webhookSecret");
  const ws = `/v1/workspaces/${WS}`;

  /** Filled in by earlier steps, read by later ones. */
  const state: { timeline?: Json[]; incidentId?: string; runId?: string; checkId?: string } = {};

  beforeAll(async () => {
    const health = await api.get("/health", null);
    expect(health.body).toMatchObject({ status: "ok" });
  });

  it("1. asks for a token and keeps other workspaces out", async () => {
    const anonymous = await api.get(`${ws}/incidents`, null);
    expect(anonymous.status).toBe(401);
    expect(anonymous.body.error.code).toBe("unauthorized");

    // Globex's owner sees Acme's workspace exactly like one that does not exist.
    const intruder = await api.get(`${ws}/incidents/${DEMO_INCIDENT}`, tokens.globexOwner);
    const missing = await api.get(`/v1/workspaces/ws_doesnotexist/incidents/${DEMO_INCIDENT}`, tokens.globexOwner);
    expect(intruder.status).toBe(404);
    expect(intruder.text).toBe(missing.text);

    const mine = await api.get("/v1/workspaces", tokens.viewer);
    expect(mine.body.data.map((w: Json) => w.id).sort()).toEqual(["ws_demo", "ws_globex_demo"]);
  });

  it("2. replays the checkout outage: the timeline holds each fixture event once", async () => {
    const before = await api.get(`${ws}/incidents/${DEMO_INCIDENT}/timeline?limit=200`, tokens.viewer);
    expect(before.status).toBe(200);
    expect(before.body.data.map((e: Json) => e.id)).toEqual(FIXTURE_EVENT_IDS);
    expect(before.body.incident.evidenceWindow).toEqual({ from: "2026-03-10T13:23:10.000Z", to: null });

    // Viewers can't replay; a maintainer replay of the stored fixture stores nothing new.
    expect((await api.post(`${ws}/events`, tokens.viewer, { events: fixture.events })).status).toBe(403);
    const replays = await Promise.all([1, 2, 3].map(() => api.post(`${ws}/events`, tokens.maintainer, { events: fixture.events })));
    for (const replay of replays) {
      expect(replay.status).toBe(200);
      expect(replay.body.data).toMatchObject({ created: 0, duplicate: 8, conflict: 0 });
    }

    const after = await api.get(`${ws}/incidents/${DEMO_INCIDENT}/timeline?limit=200`, tokens.viewer);
    expect(after.text).toBe(before.text);
    state.timeline = after.body.data;
  });

  it("3. opens the deployment and the failed CI check of the outage", async () => {
    const check = await api.get(`${ws}/events/evt_check_9002_integration`, tokens.viewer);
    expect(check.status).toBe(200);
    expect(check.body.data).toMatchObject({ kind: "check_run.completed", commitSha: DEMO_SHA });
    expect(check.body.data.data.conclusion).toBe("failure");

    const deploy = await api.get(`${ws}/events/evt_deploy_88_success`, tokens.viewer);
    expect(deploy.body.data).toMatchObject({ kind: "deployment.status", commitSha: DEMO_SHA });
    expect(deploy.body.data.data).toMatchObject({ deploymentId: "deployment-88", state: "success" });

    // Everything on the outage commit, in timeline order.
    const sameCommit = await api.get(`${ws}/events?commitSha=${DEMO_SHA}`, tokens.viewer);
    expect(sameCommit.body.data.map((e: Json) => e.id)).toEqual([
      "evt_pr_412_merged",
      "evt_check_9001_unit",
      "evt_check_9002_integration",
      "evt_deploy_88_in_progress",
      "evt_deploy_88_success",
    ]);
  });

  it("4. separates the exact-commit match from the time-only association", async () => {
    const res = await api.get(`${ws}/incidents/${DEMO_INCIDENT}/correlations`, tokens.viewer);
    expect(res.status).toBe(200);
    const exact = res.body.data.filter((c: Json) => c.strength === "exact_commit");
    const timeOnly = res.body.data.filter((c: Json) => c.strength === "time_only");
    expect(exact.length).toBeGreaterThan(0);
    expect(timeOnly.length).toBeGreaterThan(0);
    // Strongest first: every exact match comes before every time-only association.
    expect(res.body.data.findIndex((c: Json) => c.strength === "time_only")).toBe(exact.length);

    const deploy88 = exact.find((c: Json) => c.deployment.deploymentId === "deployment-88");
    expect(deploy88.commitSha).toBe(DEMO_SHA);
    expect(deploy88.evidenceIds).toEqual(
      expect.arrayContaining(["evt_deploy_88_success", "evt_pr_412_merged", "evt_check_9002_integration"]),
    );
    // A time-only association cites the alert, never claims a commit link.
    expect(timeOnly.some((c: Json) => c.evidenceIds.includes("evt_alert_checkout_5xx"))).toBe(true);
    expect(res.body.caveat).toMatch(/cause/i);
    // Every cited ID is on the incident's timeline.
    const onTimeline = new Set(state.timeline!.map((e: Json) => e.id));
    for (const c of res.body.data) for (const id of c.evidenceIds) expect(onTimeline.has(id)).toBe(true);
  });

  it("5. generates a mock report and rejects one suggested check with a reason", async () => {
    const created = await api.post(`${ws}/incidents`, tokens.maintainer, {
      title: `E2E checkout errors ${runSha.slice(0, 8)}`,
      severity: "sev2",
      startedAt: "2026-03-10T14:23:10Z",
      lookbackMinutes: 60,
      repositoryIds: [CHECKOUT_REPO, DOCS_REPO],
    });
    expect(created.status).toBe(201);
    const incidentId = created.body.data.id as string;
    state.incidentId = incidentId;
    const inc = `${ws}/incidents/${incidentId}`;

    expect((await api.post(`${inc}/investigations`, tokens.viewer)).status).toBe(403);
    const run = await api.post(`${inc}/investigations`, tokens.maintainer);
    expect(run.status).toBe(201);
    expect(run.body.reused).toBe(false);
    const again = await api.post(`${inc}/investigations`, tokens.maintainer);
    expect(again.status).toBe(200);
    expect(again.body).toMatchObject({ reused: true, data: { id: run.body.data.id } });

    const report = run.body.data.report;
    expect(report.suggestedChecks.length).toBeGreaterThan(0);
    // Every citation in the stored report is an event of this incident's timeline.
    const onTimeline = new Set(state.timeline!.map((e: Json) => e.id));
    for (const finding of report.findings) for (const id of finding.evidenceIds) expect(onTimeline.has(id)).toBe(true);

    const runId = run.body.data.id as string;
    const checkId = report.suggestedChecks[0].id as string;
    state.runId = runId;
    state.checkId = checkId;
    const decide = (token: string, body: unknown) => api.post(`${inc}/investigations/${runId}/checks/${checkId}/decision`, token, body);

    expect((await decide(tokens.maintainer, { decision: "rejected" })).status).toBe(400);
    expect((await decide(tokens.viewer, { decision: "rejected", note: "not mine to decide" })).status).toBe(403);
    const note = "Already confirmed in the gateway dashboard.";
    const rejected = await decide(tokens.maintainer, { decision: "rejected", note });
    expect(rejected.status).toBe(201);
    expect(rejected.body.data).toMatchObject({ decision: "rejected", note, checkId });
    const replayed = await decide(tokens.maintainer, { decision: "rejected", note });
    expect(replayed.body.replayed).toBe(true);
    const changedMind = await decide(tokens.owner, { decision: "accepted" });
    expect(changedMind.status).toBe(409);
    expect(changedMind.body.error.code).toBe("check_already_reviewed");

    const reviews = await api.get(`${inc}/investigations/${runId}/reviews`, tokens.viewer);
    expect(reviews.body.data.counts.rejected).toBe(1);
    const audit = await api.get(`${inc}/audit`, tokens.viewer);
    expect(audit.body.data.map((e: Json) => e.action)).toEqual(["review.refused", "review.rejected", "investigation.created"]);
  });

  it("6. replays duplicate webhook deliveries and keeps one timeline event", async () => {
    const payload = JSON.stringify({
      action: "created",
      repository: { full_name: "acme-demo/checkout-service", name: "checkout-service", owner: { login: "acme-demo" } },
      deployment_status: { id: statusId, state: "success", environment: "staging", created_at: "2026-03-09T09:00:00Z" },
      deployment: { id: statusId + 1, sha: runSha, environment: "staging" },
    });
    const first = randomUUID();

    // A wrong signature is refused before anything is read.
    const forged = await api.webhook(CHECKOUT_REPO, `whsec_${"0".repeat(64)}`, "deployment_status", first, payload);
    expect(forged.status).toBe(401);

    // GitHub redelivers the same delivery: three copies at once store one delivery.
    const copies = await Promise.all([1, 2, 3].map(() => api.webhook(CHECKOUT_REPO, secret, "deployment_status", first, payload)));
    expect(copies.map((c) => c.status).sort()).toEqual([200, 200, 202]);
    // A second delivery of the same GitHub object is stored too, but makes no second event.
    const second = randomUUID();
    expect((await api.webhook(CHECKOUT_REPO, secret, "deployment_status", second, payload)).status).toBe(202);
    // The same delivery ID with other bytes keeps the first.
    const conflict = await api.webhook(CHECKOUT_REPO, secret, "deployment_status", first, payload.replace("success", "failure"));
    expect(conflict.status).toBe(409);

    const lines = await runWorkerOnce();
    const drained = lines.find((l) => l.msg === "drained webhook deliveries");
    expect(drained).toMatchObject({ normalized: 1, duplicate: 1, failed: 0 });
    const eventId = `evt_gh_deploy_status_${statusId}`;
    // The new event left through the outbox, once.
    expect(lines.filter((l) => l.msg === "outbox message" && l.subjectId === eventId)).toHaveLength(1);

    const events = await api.get(`${ws}/events?commitSha=${runSha}`, tokens.viewer);
    expect(events.body.data.map((e: Json) => e.id)).toEqual([eventId]);
    expect(events.body.data[0].provenance).toBeDefined();

    const deliveries = await api.get(`${ws}/repositories/${CHECKOUT_REPO}/webhook-deliveries?limit=10`, tokens.viewer);
    const byId = new Map(deliveries.body.data.map((d: Json) => [d.deliveryId, d]));
    expect(byId.get(first)).toMatchObject({ receiveCount: 3, processing: { status: "normalized", eventId } });
    expect(byId.get(second)).toMatchObject({ receiveCount: 1, processing: { status: "duplicate" } });

    // Nothing is left to do, and the outage timeline did not move.
    const idle = await runWorkerOnce();
    expect(idle.find((l) => l.msg === "drained webhook deliveries")).toMatchObject({ processed: 0 });
    const timeline = await api.get(`${ws}/incidents/${DEMO_INCIDENT}/timeline?limit=200`, tokens.viewer);
    expect(timeline.body.data.map((e: Json) => e.id)).toEqual(FIXTURE_EVENT_IDS);
  });

  it("7. shows the same evidence in the web app, without the API token", async () => {
    const list = await page(webUrl, `/workspaces/${WS}/incidents`);
    expect(list.status).toBe(200);
    expect(list.html).toContain("Checkout errors after payment-retry deploy");

    const evidence = await page(webUrl, `/workspaces/${WS}/incidents/${DEMO_INCIDENT}`);
    expect(evidence.status).toBe(200);
    expect(evidence.html).toContain("Exact commit matches");
    expect(evidence.html).toContain("Time-only associations");
    for (const id of FIXTURE_EVENT_IDS) expect(evidence.html).toContain(id);
    expect(evidence.html).toContain("Adverse");

    const search = await page(webUrl, `/workspaces/${WS}/incidents?commit=${DEMO_SHA}`);
    expect(search.html).toContain(DEMO_INCIDENT);
    expect(search.html).toContain(state.incidentId!);

    for (const html of [list.html, evidence.html, search.html]) {
      expect(html).not.toContain(tokens.viewer);
      expect(html).not.toContain("stk_");
    }
    expect((await page(webUrl, `/workspaces/${WS}/incidents/inc_doesnotexist`)).status).toBe(404);
  });
});
