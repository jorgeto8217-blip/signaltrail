import { readFileSync } from "node:fs";
import type { NormalizedEvent } from "@signaltrail/contracts";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { setup } from "../test-support.js";
import { MAX_REVIEW_NOTE_LENGTH } from "./investigations.js";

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

type Review = {
  checks: { checkId: string; title: string; decision: { decision: string; note: string | null; decidedById: string } | null }[];
  counts: { pending: number; accepted: number; rejected: number };
};

describe("review decisions", () => {
  it("lets a maintainer reject a check and shows the recorded decision", async () => {
    const res = await decide("marco", "chk2", { decision: "rejected", note: "  The check failure was a known flake.  " });
    expect(res.statusCode).toBe(201);
    const { data, replayed } = res.json();
    expect(replayed).toBe(false);
    expect(data).toMatchObject({
      investigationRunId: runId,
      checkId: "chk2",
      decision: "rejected",
      note: "The check failure was a known flake.",
      incidentVersion: 1,
      decidedById: "usr_marco",
    });
    expect(data.id).toMatch(/^rvw_[a-z2-7]{20}$/);
    expect(Number.isNaN(Date.parse(data.decidedAt))).toBe(false);

    expect((await decide("olivia", "chk1", { decision: "accepted" })).json().data).toMatchObject({
      decision: "accepted",
      note: null,
      decidedById: "usr_olivia",
    });

    // A viewer can inspect the decisions, on the run and on its own route.
    const reviews = await ctx.call("vera", "GET", `${runUrl}/reviews`);
    expect(reviews.statusCode).toBe(200);
    const review = reviews.json().data as Review & { investigationRunId: string; incidentVersion: number };
    expect(review).toMatchObject({ investigationRunId: runId, incidentVersion: 1 });
    expect(review.counts).toEqual({ pending: 1, accepted: 1, rejected: 1 });
    expect(review.checks.map((c) => [c.checkId, c.decision?.decision ?? null])).toEqual([
      ["chk1", "accepted"],
      ["chk2", "rejected"],
      ["chk3", null],
    ]);
    expect(review.checks[1]!.decision).toEqual(data);
    expect((await ctx.call("vera", "GET", runUrl)).json().data.review).toEqual({ checks: review.checks, counts: review.counts });
  });

  it("treats a repeat as a replay and a different decision as a conflict", async () => {
    const body = { decision: "rejected", note: "Not needed." };
    const first = (await decide("marco", "chk3", body)).json().data;
    const again = await decide("marco", "chk3", body);
    expect(again.statusCode).toBe(200);
    expect(again.json()).toEqual({ data: first, replayed: true });

    for (const [who, other] of [
      ["marco", { decision: "accepted" }],
      ["marco", { decision: "rejected", note: "Something else." }],
      ["olivia", body],
    ] as const) {
      const res = await decide(who, "chk3", other);
      expect(res.statusCode).toBe(409);
      expect(res.json().error).toMatchObject({ code: "check_already_reviewed", details: { current: first } });
    }
    const review = (await ctx.call("vera", "GET", `${runUrl}/reviews`)).json().data as Review;
    expect(review.counts).toEqual({ pending: 2, accepted: 0, rejected: 1 });
  });

  it("stores one decision when maintainers decide at the same time", async () => {
    const results = await Promise.all([
      decide("marco", "chk1", { decision: "accepted" }),
      decide("olivia", "chk1", { decision: "rejected", note: "No." }),
      decide("marco", "chk1", { decision: "accepted" }),
    ]);
    expect(results.filter((r) => r.statusCode === 201)).toHaveLength(1);
    const review = (await ctx.call("vera", "GET", `${runUrl}/reviews`)).json().data as Review;
    expect(review.counts.pending).toBe(2);
    expect(review.counts.accepted + review.counts.rejected).toBe(1);
  });

  it("refuses decisions on a run made for an older incident version", async () => {
    expect((await decide("marco", "chk1", { decision: "accepted" })).statusCode).toBe(201);
    expect((await ctx.call("marco", "PATCH", `${incidents}/${incidentId}`, { version: 1, severity: "sev1" })).statusCode).toBe(200);
    const res = await decide("marco", "chk2", { decision: "accepted" });
    expect(res.statusCode).toBe(409);
    expect(res.json().error).toMatchObject({
      code: "investigation_outdated",
      details: { runIncidentVersion: 1, currentIncidentVersion: 2 },
    });
    // The decision made before the change stays and can still be replayed.
    expect((await decide("marco", "chk1", { decision: "accepted" })).statusCode).toBe(200);
    // A new run for version 2 can be reviewed.
    const fresh = (await ctx.call("marco", "POST", `${incidents}/${incidentId}/investigations`, {})).json().data.id as string;
    const ok = await ctx.call("marco", "POST", `${incidents}/${incidentId}/investigations/${fresh}/checks/chk2/decision`, {
      decision: "accepted",
    });
    expect(ok.statusCode).toBe(201);
    expect(ok.json().data.incidentVersion).toBe(2);
  });

  it("enforces roles, tenancy and input rules", async () => {
    const accept = { decision: "accepted" };
    expect((await decide("vera", "chk1", accept)).statusCode).toBe(403);
    expect((await decide(null, "chk1", accept)).statusCode).toBe(401);
    expect((await decide("gabe", "chk1", accept)).json().error.code).toBe("workspace_not_found");

    for (const bad of [
      {},
      { decision: "maybe" },
      { decision: "rejected" },
      { decision: "rejected", note: "   " },
      { decision: "accepted", note: "x".repeat(MAX_REVIEW_NOTE_LENGTH + 1) },
      { decision: "accepted", extra: true },
    ]) {
      const res = await decide("marco", "chk1", bad);
      expect(res.statusCode).toBe(400);
      expect(res.json().error.code).toBe("invalid_request");
    }
    expect((await decide("marco", "chk1", { decision: "accepted", note: "x".repeat(MAX_REVIEW_NOTE_LENGTH) })).statusCode).toBe(
      201,
    );

    expect((await decide("marco", "chk99", accept)).json().error.code).toBe("check_not_found");
    expect((await decide("marco", "f1", accept)).json().error.code).toBe("check_not_found");
    const missingRun = await ctx.call("marco", "POST", `${incidents}/${incidentId}/investigations/inv_missing/checks/chk1/decision`, accept);
    expect(missingRun.json().error.code).toBe("investigation_not_found");
    expect((await ctx.call("vera", "GET", `${incidents}/${incidentId}/investigations/inv_missing/reviews`)).statusCode).toBe(404);
    expect((await ctx.call("marco", "POST", `${incidents}/inc_missing/investigations/${runId}/checks/chk1/decision`, accept)).json().error.code).toBe(
      "incident_not_found",
    );

    // Another incident of the same workspace cannot reach the run.
    const repoIds = ((await ctx.call("vera", "GET", `/v1/workspaces/${acme}/repositories`)).json().data as { id: string }[]).map(
      (r) => r.id,
    );
    const other = (
      await ctx.call("marco", "POST", incidents, { title: "Other", severity: "sev4", startedAt: "2026-03-10T14:23:10Z", repositoryIds: repoIds })
    ).json().data.id as string;
    const res = await ctx.call("marco", "POST", `${incidents}/${other}/investigations/${runId}/checks/chk2/decision`, accept);
    expect(res.json().error.code).toBe("investigation_not_found");
    // Another workspace's maintainer cannot reach it either.
    const globexIncident = (
      await ctx.call("gabe", "POST", `/v1/workspaces/${globex}/incidents`, {
        title: "Payments",
        severity: "sev3",
        startedAt: "2026-03-10T14:23:10Z",
        repositoryIds: [globexRepo],
      })
    ).json().data.id as string;
    const foreign = await ctx.call(
      "gabe",
      "POST",
      `/v1/workspaces/${globex}/incidents/${globexIncident}/investigations/${runId}/checks/chk2/decision`,
      accept,
    );
    expect(foreign.json().error.code).toBe("investigation_not_found");
    const review = (await ctx.call("vera", "GET", `${runUrl}/reviews`)).json().data as Review;
    expect(review.counts).toEqual({ pending: 2, accepted: 1, rejected: 0 });
  });
});
