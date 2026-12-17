import { readFileSync } from "node:fs";
import type { NormalizedEvent } from "@signaltrail/contracts";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { drainDeliveries } from "../normalization/processor.js";
import { deploymentStatusPayload } from "../normalization/test-payloads.js";
import { drainOutbox } from "../outbox/relay.js";
import { routeInventory } from "../server.js";
import { people, setup, type Person } from "../test-support.js";
import { signPayload } from "../webhooks/signature.js";

// Tenant isolation, checked route by route: every workspace route is probed
// with another workspace's real IDs, and nothing may be read or written.

const fixture = JSON.parse(
  readFileSync(new URL("../../../../packages/contracts/fixtures/checkout-outage.json", import.meta.url), "utf8"),
) as { events: NormalizedEvent[] };

type Method = "GET" | "POST" | "PATCH" | "DELETE";

/** How each route is reached. A new route fails the inventory test until it is listed here. */
const ACCESS: Record<string, "public" | "signed" | "user" | "workspace"> = {
  "GET /health": "public",
  "GET /metrics": "public", // separate bearer token, off unless METRICS_TOKEN is set
  "POST /v1/webhooks/github/:repositoryId": "signed", // HMAC of the repository's own secret
  "GET /v1/workspaces": "user",
  "POST /v1/workspaces": "user",
  "GET /v1/workspaces/:workspaceId": "workspace",
  "GET /v1/workspaces/:workspaceId/members": "workspace",
  "POST /v1/workspaces/:workspaceId/members": "workspace",
  "PATCH /v1/workspaces/:workspaceId/members/:userId": "workspace",
  "DELETE /v1/workspaces/:workspaceId/members/:userId": "workspace",
  "GET /v1/workspaces/:workspaceId/repositories": "workspace",
  "POST /v1/workspaces/:workspaceId/repositories": "workspace",
  "GET /v1/workspaces/:workspaceId/repositories/:repositoryId": "workspace",
  "DELETE /v1/workspaces/:workspaceId/repositories/:repositoryId": "workspace",
  "POST /v1/workspaces/:workspaceId/repositories/:repositoryId/webhook-secret": "workspace",
  "GET /v1/workspaces/:workspaceId/repositories/:repositoryId/webhook-deliveries": "workspace",
  "POST /v1/workspaces/:workspaceId/events": "workspace",
  "GET /v1/workspaces/:workspaceId/events": "workspace",
  "GET /v1/workspaces/:workspaceId/events/:eventId": "workspace",
  "POST /v1/workspaces/:workspaceId/incidents": "workspace",
  "GET /v1/workspaces/:workspaceId/incidents": "workspace",
  "GET /v1/workspaces/:workspaceId/incidents/:incidentId": "workspace",
  "PATCH /v1/workspaces/:workspaceId/incidents/:incidentId": "workspace",
  "GET /v1/workspaces/:workspaceId/incidents/:incidentId/timeline": "workspace",
  "GET /v1/workspaces/:workspaceId/incidents/:incidentId/correlations": "workspace",
  "GET /v1/workspaces/:workspaceId/incidents/:incidentId/audit": "workspace",
  "POST /v1/workspaces/:workspaceId/incidents/:incidentId/investigations": "workspace",
  "GET /v1/workspaces/:workspaceId/incidents/:incidentId/investigations": "workspace",
  "GET /v1/workspaces/:workspaceId/incidents/:incidentId/investigations/:runId": "workspace",
  "GET /v1/workspaces/:workspaceId/incidents/:incidentId/investigations/:runId/reviews": "workspace",
  "POST /v1/workspaces/:workspaceId/incidents/:incidentId/investigations/:runId/checks/:checkId/decision": "workspace",
  "GET /v1/workspaces/:workspaceId/failed-jobs": "workspace",
  "POST /v1/workspaces/:workspaceId/webhook-deliveries/:recordId/requeue": "workspace",
  "POST /v1/workspaces/:workspaceId/outbox-messages/:messageId/requeue": "workspace",
};

let ctx = setup();
afterEach(async () => {
  await ctx.app.close();
  ctx = setup();
});

/** Every record the store holds, serialized, to prove a refused request changed nothing. */
function snapshot(): string {
  return JSON.stringify(
    Object.entries(ctx.store).map(([key, value]) => [
      key,
      value instanceof Map ? [...value.entries()] : value instanceof Set ? [...value] : value,
    ]),
  );
}

type Ids = Record<string, string>;

/**
 * A workspace with one record of every kind: members, repositories with a
 * webhook secret, replayed events, an incident with an investigation run and
 * a review, a failed webhook delivery and a failed outbox message.
 */
async function populate(owner: Person, name: string, extraMember: Person | null): Promise<Ids> {
  const ws = (await ctx.call(owner, "POST", "/v1/workspaces", { name })).json().data.id as string;
  if (extraMember !== null) {
    await ctx.call(owner, "POST", `/v1/workspaces/${ws}/members`, { email: people[extraMember].email, role: "viewer" });
  }
  const repos: string[] = [];
  for (const repo of ["checkout-service", "storefront-docs"]) {
    repos.push(
      (await ctx.call(owner, "POST", `/v1/workspaces/${ws}/repositories`, { owner: "acme-demo", name: repo })).json().data
        .id as string,
    );
  }
  const repositoryId = repos[0]!;
  const secret = (await ctx.call(owner, "POST", `/v1/workspaces/${ws}/repositories/${repositoryId}/webhook-secret`)).json()
    .data.webhook.secret as string;

  // Event IDs are unique per workspace; give each workspace its own so a probe
  // with the other workspace's ID cannot land on a same-named local record.
  const tag = name.toLowerCase();
  const events = structuredClone(fixture.events).map((e) => ({ ...e, id: `${e.id}_${tag}`, workspaceId: ws }));
  expect((await ctx.call(owner, "POST", `/v1/workspaces/${ws}/events`, { events })).statusCode).toBe(200);
  const eventId = events[0]!.id;

  const incident = await ctx.call(owner, "POST", `/v1/workspaces/${ws}/incidents`, {
    title: `${name} checkout errors`,
    severity: "sev2",
    startedAt: "2026-03-10T14:23:10Z",
    repositoryIds: repos,
  });
  const incidentId = incident.json().data.id as string;
  const run = await ctx.call(owner, "POST", `/v1/workspaces/${ws}/incidents/${incidentId}/investigations`, {});
  const runId = run.json().data.id as string;
  const checkId = run.json().data.report.suggestedChecks[0].id as string;
  await ctx.call(owner, "POST", `/v1/workspaces/${ws}/incidents/${incidentId}/investigations/${runId}/checks/chk2/decision`, {
    decision: "rejected",
    note: "Known flake.",
  });

  const body = JSON.stringify(deploymentStatusPayload({ fullName: "acme-demo/checkout-service" }));
  const delivery = await ctx.app.inject({
    method: "POST",
    url: `/v1/webhooks/github/${repositoryId}`,
    payload: body,
    headers: {
      "content-type": "application/json",
      "x-github-event": "deployment_status",
      "x-github-delivery": `${name}-delivery-1`,
      "x-hub-signature-256": signPayload(secret, body),
    },
  });
  expect(delivery.statusCode).toBe(202);
  return {
    workspaceId: ws,
    repositoryId,
    eventId,
    incidentId,
    runId,
    checkId,
    userId: people[owner].id,
    recordId: delivery.json().data.recordId as string,
    secret,
  };
}

/** Makes the delivery and the outbox messages of both workspaces fail for good. */
async function failEverything(ids: Ids[]) {
  const insert = ctx.store.insertEvent.bind(ctx.store);
  ctx.store.insertEvent = async () => {
    throw new Error("connection reset");
  };
  await drainDeliveries(ctx.store, { retryDelayMs: () => 0, maxAttempts: 1 });
  ctx.store.insertEvent = insert;
  const failing = { name: "down", publish: async () => Promise.reject(new Error("queue unreachable")) };
  await drainOutbox(ctx.store, failing, { retryDelayMs: () => 0, maxAttempts: 1 });
  for (const target of ids) {
    const failed = await ctx.store.listOutboxMessages(target.workspaceId, { status: "failed", limit: 1 });
    target.messageId = failed[0]!.id;
    const deliveries = await ctx.store.listDeliveries(target.workspaceId, target.repositoryId!, { limit: 10 });
    expect(deliveries.map((d) => d.processing.status)).toEqual(["failed"]);
  }
}

/** Valid-shaped bodies, so a refusal is about access and not about input. */
function bodyFor(method: Method, url: string, ids: Ids, inWorkspace: string): object | undefined {
  const key = `${method} ${url}`;
  if (key.endsWith("POST /v1/workspaces/:workspaceId/members")) return { email: people.vera.email, role: "viewer" };
  if (key.endsWith("PATCH /v1/workspaces/:workspaceId/members/:userId")) return { role: "viewer" };
  if (key.endsWith("POST /v1/workspaces/:workspaceId/repositories")) return { owner: "acme-demo", name: "new-repo" };
  if (key.endsWith("POST /v1/workspaces/:workspaceId/events")) {
    return { events: [{ ...structuredClone(fixture.events[0]!), id: "evt_isolation_probe", workspaceId: inWorkspace }] };
  }
  if (key.endsWith("POST /v1/workspaces/:workspaceId/incidents")) {
    return { title: "Probe", severity: "sev3", startedAt: "2026-03-10T14:00:00Z", repositoryIds: [ids.repositoryId] };
  }
  if (key.endsWith("PATCH /v1/workspaces/:workspaceId/incidents/:incidentId")) return { version: 1, status: "resolved" };
  if (key.endsWith("/investigations")) return method === "POST" ? {} : undefined;
  if (key.endsWith("/decision")) return { decision: "accepted" };
  return method === "GET" || method === "DELETE" ? undefined : {};
}

function fill(url: string, ids: Ids, workspaceId: string): string {
  return url.replace(/:(\w+)/g, (_, name: string) => (name === "workspaceId" ? workspaceId : ids[name]!));
}

const workspaceRoutes = () =>
  routeInventory(ctx.app)
    .filter((r) => ACCESS[`${r.method} ${r.url}`] === "workspace")
    .map((r) => ({ method: r.method as Method, url: r.url }));

describe("route inventory", () => {
  it("gives every registered route an access rule, and every listed rule a route", async () => {
    await ctx.app.ready(); // plugins such as the webhook scope register their routes on ready
    const registered = routeInventory(ctx.app).map((r) => `${r.method} ${r.url}`);
    expect(registered.filter((r) => !(r in ACCESS))).toEqual([]);
    expect(Object.keys(ACCESS).filter((r) => !registered.includes(r))).toEqual([]);
    expect(workspaceRoutes().every((r) => r.url.startsWith("/v1/workspaces/:workspaceId"))).toBe(true);
  });
});

describe("tenant isolation", () => {
  let acme: Ids;
  let globex: Ids;

  beforeEach(async () => {
    acme = await populate("olivia", "Acme", "marco");
    globex = await populate("gabe", "Globex", null);
    await failEverything([acme, globex]);
  });

  it("answers a non-member with the same 404 as a workspace that does not exist, on every route", async () => {
    const before = snapshot();
    const routes = workspaceRoutes();
    expect(routes).toHaveLength(29);
    for (const { method, url } of routes) {
      const probe = async (workspaceId: string) => {
        const res = await ctx.call("olivia", method, fill(url, globex, workspaceId), bodyFor(method, url, globex, workspaceId));
        return { status: res.statusCode, body: res.body };
      };
      const foreign = await probe(globex.workspaceId);
      const missing = await probe("ws_aaaaaaaaaaaaaaaaaaaa");
      expect({ route: `${method} ${url}`, ...foreign }).toEqual({ route: `${method} ${url}`, ...missing });
      expect(foreign.status).toBe(404);
      expect(JSON.parse(foreign.body).error.code).toBe("workspace_not_found");
    }
    expect(snapshot()).toBe(before);
  });

  it("refuses another workspace's records under a workspace the caller owns, without reading or writing them", async () => {
    const before = snapshot();
    const secrets = [globex.eventId!, globex.incidentId, globex.runId, globex.recordId, globex.messageId, "Globex checkout errors"];
    const routes = workspaceRoutes().filter((r) => /:(?!workspaceId)\w+/.test(r.url) && !r.url.endsWith("/members/:userId"));
    expect(routes.length).toBeGreaterThan(15);
    for (const { method, url } of routes) {
      const res = await ctx.call("olivia", method, fill(url, globex, acme.workspaceId), bodyFor(method, url, globex, acme.workspaceId));
      const route = `${method} ${url}`;
      expect({ route, status: res.statusCode }).toEqual({ route, status: 404 });
      expect(res.json().error.code).toMatch(/_not_found$/);
      for (const secret of secrets) expect({ route, leaked: res.body.includes(secret) }).toEqual({ route, leaked: false });
    }
    expect(snapshot()).toBe(before);
  });

  it("does not let an owner change or remove a member of another workspace through their own", async () => {
    const before = snapshot();
    for (const method of ["PATCH", "DELETE"] as const) {
      const url = `/v1/workspaces/${acme.workspaceId}/members/${people.gabe.id}`;
      const res = await ctx.call("olivia", method, url, method === "PATCH" ? { role: "viewer" } : undefined);
      expect(res.statusCode).toBe(404);
      expect(res.json().error.code).toBe("member_not_found");
    }
    expect(snapshot()).toBe(before);
  });

  it("refuses another workspace's IDs inside request bodies and filters", async () => {
    const before = snapshot();
    const incident = await ctx.call("olivia", "POST", `/v1/workspaces/${acme.workspaceId}/incidents`, {
      title: "Borrowed repository",
      severity: "sev3",
      startedAt: "2026-03-10T14:00:00Z",
      repositoryIds: [globex.repositoryId],
    });
    expect(incident.statusCode).toBe(422);

    const events = await ctx.call("olivia", "POST", `/v1/workspaces/${acme.workspaceId}/events`, {
      events: [{ ...structuredClone(fixture.events[0]!), id: "evt_borrowed", workspaceId: globex.workspaceId }],
    });
    expect(events.statusCode).toBe(422);
    expect(snapshot()).toBe(before);

    const filtered = await ctx.call(
      "olivia",
      "GET",
      `/v1/workspaces/${acme.workspaceId}/events?repositoryId=${globex.repositoryId}`,
    );
    expect(filtered.statusCode).toBe(200);
    expect(filtered.json().data).toEqual([]);

    const timeline = await ctx.call(
      "olivia",
      "GET",
      `/v1/workspaces/${acme.workspaceId}/incidents/${acme.incidentId}/timeline?repositoryId=${globex.repositoryId}`,
    );
    expect(timeline.statusCode).toBe(400);

    const searched = await ctx.call("olivia", "GET", `/v1/workspaces/${acme.workspaceId}/incidents?q=${globex.incidentId}`);
    expect(searched.json().data).toEqual([]);
    const byTitle = await ctx.call("olivia", "GET", `/v1/workspaces/${acme.workspaceId}/incidents?q=Globex`);
    expect(byTitle.json().data).toEqual([]);
  });

  it("lists only the caller's workspaces and failed jobs", async () => {
    const listed = (await ctx.call("olivia", "GET", "/v1/workspaces")).json().data as { id: string }[];
    expect(listed.map((w) => w.id)).toEqual([acme.workspaceId]);
    const failed = (await ctx.call("marco", "GET", `/v1/workspaces/${acme.workspaceId}/failed-jobs`)).json().data;
    expect(failed.deliveries.map((d: { id: string }) => d.id)).toEqual([acme.recordId]);
    expect(failed.outboxMessages.every((m: { workspaceId?: string }) => m.workspaceId !== globex.workspaceId)).toBe(true);
    expect(JSON.stringify(failed)).not.toContain(globex.workspaceId);
  });

  it("rejects a webhook for one workspace's repository signed with another workspace's secret", async () => {
    const before = snapshot();
    const body = JSON.stringify(deploymentStatusPayload({ fullName: "acme-demo/checkout-service" }));
    const res = await ctx.app.inject({
      method: "POST",
      url: `/v1/webhooks/github/${globex.repositoryId}`,
      payload: body,
      headers: {
        "content-type": "application/json",
        "x-github-event": "deployment_status",
        "x-github-delivery": "cross-signed",
        "x-hub-signature-256": signPayload(acme.secret!, body),
      },
    });
    expect(res.statusCode).toBe(401);
    expect(res.json().error.code).toBe("invalid_signature");
    expect(snapshot()).toBe(before);
  });
});
