import { readFileSync } from "node:fs";
import type { NormalizedEvent } from "@signaltrail/contracts";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { setup } from "../test-support.js";

const fixture = JSON.parse(
  readFileSync(new URL("../../../../packages/contracts/fixtures/checkout-outage.json", import.meta.url), "utf8"),
) as { events: NormalizedEvent[] };

const outage = (workspaceId: string): NormalizedEvent[] =>
  structuredClone(fixture.events).map((e) => ({ ...e, workspaceId }));

let ctx = setup();
let acme: string;
let globex: string;
let quietRepo: string;
let checkout: string;
let docs: string;
let incidents: string;

// Default lookback (240 min) covers the whole fixture; 15 minutes starts at 14:08:10, after both PR merges.
const base = { title: "Checkout errors", severity: "sev2", startedAt: "2026-03-10T14:23:10Z" };

beforeEach(async () => {
  ({ acme, globex, acmeRepo: quietRepo } = await ctx.twoWorkspaces());
  const connect = async (name: string) =>
    (await ctx.call("olivia", "POST", `/v1/workspaces/${acme}/repositories`, { owner: "acme-demo", name })).json()
      .data.id as string;
  checkout = await connect("checkout-service");
  docs = await connect("storefront-docs");
  expect((await ctx.call("marco", "POST", `/v1/workspaces/${acme}/events`, { events: outage(acme) })).statusCode).toBe(
    200,
  );
  incidents = `/v1/workspaces/${acme}/incidents`;
});

afterEach(async () => {
  await ctx.app.close();
  ctx = setup();
});

async function createIncident(body: object = {}) {
  const res = await ctx.call("marco", "POST", incidents, { ...base, repositoryIds: [checkout, docs], ...body });
  expect(res.statusCode).toBe(201);
  return res.json().data as { id: string; version: number };
}

type Correlation = {
  repositoryId: string;
  commitSha: string;
  deployment: { deploymentId: string };
  matches: { eventId: string }[];
  evidenceIds: string[];
  sameCommitOutsideWindow: number;
};

async function correlations(incidentId: string) {
  const res = await ctx.call("vera", "GET", `${incidents}/${incidentId}/correlations`);
  expect(res.statusCode).toBe(200);
  return res.json() as { data: Correlation[]; rules: unknown[]; caveat: string; truncated: boolean; incident: object };
}

describe("incident correlations", () => {
  it("matches each deployment to the same-commit PR and checks", async () => {
    const incident = await createIncident();
    const body = await correlations(incident.id);
    expect(body.rules).toEqual([expect.objectContaining({ id: "exact_sha", version: 1 })]);
    expect(body.caveat).toMatch(/not that a change caused the incident/);
    expect(body.truncated).toBe(false);
    expect(body.incident).toEqual({
      id: incident.id,
      version: 1,
      repositoryIds: [checkout, docs].sort(),
      evidenceWindow: { from: "2026-03-10T10:23:10.000Z", to: null },
    });

    expect(body.data.map((c) => [c.repositoryId, c.deployment.deploymentId])).toEqual([
      [docs, "deployment-7"],
      [checkout, "deployment-88"],
    ]);
    expect(body.data[1]!.matches.map((m) => m.eventId)).toEqual([
      "evt_pr_412_merged",
      "evt_check_9001_unit",
      "evt_check_9002_integration",
    ]);
    expect(body.data[0]!.matches.map((m) => m.eventId)).toEqual(["evt_pr_57_merged"]);
  });

  it("cites only events on the incident's timeline", async () => {
    const incident = await createIncident({ lookbackMinutes: 15 });
    const body = await correlations(incident.id);
    const timeline = await ctx.call("vera", "GET", `${incidents}/${incident.id}/timeline?limit=200`);
    const onTimeline = new Set(timeline.json().data.map((e: { id: string }) => e.id));

    for (const c of body.data) for (const id of c.evidenceIds) expect(onTimeline.has(id), id).toBe(true);
    const prod = body.data.find((c) => c.repositoryId === checkout)!;
    expect(prod.matches.map((m) => m.eventId)).toEqual(["evt_check_9001_unit", "evt_check_9002_integration"]);
    expect(prod.sameCommitOutsideWindow).toBe(1);
  });

  it("only looks at the repositories the incident covers", async () => {
    const incident = await createIncident({ repositoryIds: [checkout] });
    const body = await correlations(incident.id);
    expect(body.data.map((c) => c.deployment.deploymentId)).toEqual(["deployment-88"]);
  });

  it("follows changes to the incident window", async () => {
    const incident = await createIncident({ lookbackMinutes: 15 });
    const patch = await ctx.call("marco", "PATCH", `${incidents}/${incident.id}`, { version: 1, lookbackMinutes: 240 });
    expect(patch.statusCode).toBe(200);
    const body = await correlations(incident.id);
    expect(body.incident).toMatchObject({ version: 2 });
    expect(body.data.find((c) => c.repositoryId === checkout)!.sameCommitOutsideWindow).toBe(0);
  });

  it("returns no correlations when the covered repositories have no deployments", async () => {
    const quiet = await createIncident({ repositoryIds: [quietRepo] });
    expect((await correlations(quiet.id)).data).toEqual([]);
  });

  it("refuses query parameters and hides incidents from other workspaces", async () => {
    const incident = await createIncident();
    const url = `${incidents}/${incident.id}/correlations`;
    const extra = await ctx.call("vera", "GET", `${url}?rule=exact_sha`);
    expect(extra.statusCode).toBe(400);
    expect(extra.json().error.code).toBe("invalid_request");

    expect((await ctx.call(null, "GET", url)).statusCode).toBe(401);
    expect((await ctx.call("gabe", "GET", url)).statusCode).toBe(404);
    const viaGlobex = await ctx.call("gabe", "GET", `/v1/workspaces/${globex}/incidents/${incident.id}/correlations`);
    expect(viaGlobex.statusCode).toBe(404);
    expect(viaGlobex.json().error.code).toBe("incident_not_found");
    expect((await ctx.call("vera", "GET", `${incidents}/inc_missing/correlations`)).statusCode).toBe(404);
  });
});
