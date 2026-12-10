import { readFileSync } from "node:fs";
import type { NormalizedEvent } from "@signaltrail/contracts";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { setup } from "../test-support.js";

const fixture = JSON.parse(
  readFileSync(new URL("../../../../packages/contracts/fixtures/checkout-outage.json", import.meta.url), "utf8"),
) as { events: NormalizedEvent[] };

let ctx = setup();
let acme: string;
let globex: string;
let globexRepo: string;
let incidents: string;
let incidentId: string;
let runId: string;
let runUrl: string;

beforeEach(async () => {
  ({ acme, globex, globexRepo } = await ctx.twoWorkspaces());
  const checkout = (
    await ctx.call("olivia", "POST", `/v1/workspaces/${acme}/repositories`, { owner: "acme-demo", name: "checkout-service" })
  ).json().data.id as string;
  await ctx.call("olivia", "POST", `/v1/workspaces/${acme}/repositories`, { owner: "acme-demo", name: "storefront-docs" });
  const events = structuredClone(fixture.events).map((e) => ({ ...e, workspaceId: acme }));
  expect((await ctx.call("marco", "POST", `/v1/workspaces/${acme}/events`, { events })).statusCode).toBe(200);
  incidents = `/v1/workspaces/${acme}/incidents`;
  const repos = (await ctx.call("vera", "GET", `/v1/workspaces/${acme}/repositories`)).json().data as { id: string }[];
  const incident = await ctx.call("marco", "POST", incidents, {
    title: "Checkout errors",
    severity: "sev2",
    startedAt: "2026-03-10T14:23:10Z",
    repositoryIds: [checkout, ...repos.map((r) => r.id).filter((id) => id !== checkout)],
  });
  incidentId = incident.json().data.id as string;
  const run = await ctx.call("marco", "POST", `${incidents}/${incidentId}/investigations`, {});
  runId = run.json().data.id as string;
  runUrl = `${incidents}/${incidentId}/investigations/${runId}`;
});

afterEach(async () => {
  await ctx.app.close();
  ctx = setup();
});

const decide = (who: string | null, checkId: string, body: object) =>
  ctx.call(who, "POST", `${runUrl}/checks/${checkId}/decision`, body);

type Entry = {
  id: string;
  action: string;
  actorId: string;
  investigationRunId: string | null;
  checkId: string | null;
  details: Record<string, unknown>;
  occurredAt: string;
};

const auditUrl = () => `${incidents}/${incidentId}/audit`;
const audit = async (query = "") => {
  const res = await ctx.call("vera", "GET", `${auditUrl()}${query}`);
  expect(res.statusCode).toBe(200);
  return res.json() as { data: Entry[]; nextCursor: string | null };
};

describe("review history", () => {
  it("records the run, each decision and refused attempts, newest first", async () => {
    const rejected = (await decide("marco", "chk2", { decision: "rejected", note: "Known flake." })).json().data;
    const accepted = (await decide("olivia", "chk1", { decision: "accepted" })).json().data;
    // A replay adds nothing; a conflicting decision is refused and recorded.
    expect((await decide("marco", "chk2", { decision: "rejected", note: "Known flake." })).statusCode).toBe(200);
    expect((await decide("olivia", "chk2", { decision: "accepted" })).statusCode).toBe(409);

    const { data, nextCursor } = await audit();
    expect(nextCursor).toBeNull();
    expect(data.map((e) => [e.action, e.actorId, e.checkId])).toEqual([
      ["review.refused", "usr_olivia", "chk2"],
      ["review.accepted", "usr_olivia", "chk1"],
      ["review.rejected", "usr_marco", "chk2"],
      ["investigation.created", "usr_marco", null],
    ]);
    for (const e of data) {
      expect(e.id).toMatch(/^aud_[a-z2-7]{20}$/);
      expect(e.investigationRunId).toBe(runId);
    }
    const [refused, acc, rej, created] = data;
    expect(created!.details).toMatchObject({
      incidentVersion: 1,
      investigator: { name: "mock", version: 1 },
      suggestedChecks: ["chk1", "chk2", "chk3"],
    });
    expect(created!.details.evidenceDigest).toMatch(/^[0-9a-f]{64}$/);
    expect(rej!.details).toEqual({ decisionId: rejected.id, incidentVersion: 1, note: "Known flake." });
    expect(rej!.occurredAt).toBe(rejected.decidedAt);
    expect(acc!.details).toEqual({ decisionId: accepted.id, incidentVersion: 1, note: null });
    expect(refused!.details).toEqual({
      reason: "check_already_reviewed",
      attempted: { decision: "accepted", note: null },
      recordedDecisionId: rejected.id,
    });
  });

  it("records refusals on an outdated run and a reused run only once", async () => {
    // Asking again for the same evidence reuses the run and adds no entry.
    expect((await ctx.call("marco", "POST", `${incidents}/${incidentId}/investigations`, {})).statusCode).toBe(200);
    expect((await ctx.call("marco", "PATCH", `${incidents}/${incidentId}`, { version: 1, severity: "sev1" })).statusCode).toBe(200);
    expect((await decide("marco", "chk1", { decision: "rejected", note: "Too late?" })).statusCode).toBe(409);
    const { data } = await audit();
    expect(data.map((e) => e.action)).toEqual(["review.refused", "investigation.created"]);
    expect(data[0]!.details).toEqual({
      reason: "investigation_outdated",
      attempted: { decision: "rejected", note: "Too late?" },
      runIncidentVersion: 1,
      currentIncidentVersion: 2,
    });
    // Invalid requests (403, 400, unknown check) are not part of the history.
    expect((await decide("vera", "chk1", { decision: "accepted" })).statusCode).toBe(403);
    expect((await decide("marco", "chk1", { decision: "rejected" })).statusCode).toBe(400);
    expect((await decide("marco", "chk99", { decision: "accepted" })).statusCode).toBe(404);
    expect((await audit()).data).toHaveLength(2);
  });

  it("pages and filters the history", async () => {
    for (const id of ["chk1", "chk2", "chk3"]) {
      expect((await decide("marco", id, { decision: "accepted" })).statusCode).toBe(201);
    }
    const first = await audit("?limit=3");
    expect(first.data.map((e) => e.checkId)).toEqual(["chk3", "chk2", "chk1"]);
    expect(first.nextCursor).not.toBeNull();
    const second = await audit(`?limit=3&cursor=${first.nextCursor}`);
    expect(second.data.map((e) => e.action)).toEqual(["investigation.created"]);
    expect(second.nextCursor).toBeNull();

    expect((await audit("?action=investigation.created")).data).toHaveLength(1);
    expect((await audit(`?action=review.accepted&investigationRunId=${runId}`)).data).toHaveLength(3);
    expect((await audit("?investigationRunId=inv_other")).data).toHaveLength(0);

    for (const bad of ["?limit=0", "?limit=101", "?action=review.deleted", "?investigationRunId=nope", "?extra=1"]) {
      const res = await ctx.call("vera", "GET", `${auditUrl()}${bad}`);
      expect(res.statusCode).toBe(400);
      expect(res.json().error.code).toBe("invalid_request");
    }
    for (const bad of ["garbage", Buffer.from(JSON.stringify(["2026-01-01T00:00:00.000Z", "rvw_x"])).toString("base64url")]) {
      expect((await ctx.call("vera", "GET", `${auditUrl()}?cursor=${bad}`)).json().error.code).toBe("invalid_cursor");
    }
  });

  it("is visible to members only and stays inside its incident", async () => {
    expect((await ctx.call(null, "GET", auditUrl())).statusCode).toBe(401);
    expect((await ctx.call("gabe", "GET", auditUrl())).json().error.code).toBe("workspace_not_found");
    expect((await ctx.call("vera", "GET", `${incidents}/inc_missing/audit`)).json().error.code).toBe("incident_not_found");
    const globexIncident = (
      await ctx.call("gabe", "POST", `/v1/workspaces/${globex}/incidents`, {
        title: "Payments",
        severity: "sev3",
        startedAt: "2026-03-10T14:23:10Z",
        repositoryIds: [globexRepo],
      })
    ).json().data.id as string;
    expect((await ctx.call("gabe", "GET", `/v1/workspaces/${globex}/incidents/${globexIncident}/audit`)).json().data).toEqual([]);
    expect((await ctx.call("gabe", "GET", `/v1/workspaces/${globex}/incidents/${incidentId}/audit`)).statusCode).toBe(404);
  });
});
