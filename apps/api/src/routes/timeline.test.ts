import { readFileSync } from "node:fs";
import type { NormalizedEvent } from "@signaltrail/contracts";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { setup } from "../test-support.js";

const fixture = JSON.parse(
  readFileSync(new URL("../../../../packages/contracts/fixtures/checkout-outage.json", import.meta.url), "utf8"),
) as { events: NormalizedEvent[] };

/** The checkout-outage fixture, moved into `workspaceId`. */
function outage(workspaceId: string): NormalizedEvent[] {
  return structuredClone(fixture.events).map((e) => ({ ...e, workspaceId }));
}

let ctx = setup();
let acme: string;
let globex: string;
let quietRepo: string;
let checkout: string;
let docs: string;
let incidents: string;

// The alert fires at 14:23:10; a 15-minute lookback starts the window at 14:08:10.
const base = { title: "Checkout errors", severity: "sev2", startedAt: "2026-03-10T14:23:10Z", lookbackMinutes: 15 };
const inWindow = [
  "evt_check_9001_unit",
  "evt_check_9002_integration",
  "evt_deploy_7_docs_success",
  "evt_deploy_88_in_progress",
  "evt_deploy_88_success",
  "evt_alert_checkout_5xx",
];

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

/** Follows `nextCursor` to the end and returns every page's event IDs. */
async function allPages(url: string, limit: number) {
  const pages: string[][] = [];
  let cursor: string | null = null;
  do {
    const sep = url.includes("?") ? "&" : "?";
    const res = await ctx.call("vera", "GET", `${url}${sep}limit=${limit}${cursor === null ? "" : `&cursor=${cursor}`}`);
    expect(res.statusCode).toBe(200);
    const body = res.json() as { data: { id: string }[]; nextCursor: string | null };
    pages.push(body.data.map((e) => e.id));
    cursor = body.nextCursor;
  } while (cursor !== null && pages.length < 20);
  return pages;
}

describe("incident timelines", () => {
  it("pages through the evidence window in timeline order", async () => {
    const incident = await createIncident();
    const url = `${incidents}/${incident.id}/timeline`;

    const first = await ctx.call("vera", "GET", `${url}?limit=4`);
    expect(first.statusCode).toBe(200);
    const body = first.json();
    expect(body.incident).toEqual({
      id: incident.id,
      version: 1,
      repositoryIds: [checkout, docs].sort(),
      evidenceWindow: { from: "2026-03-10T14:08:10.000Z", to: null },
    });
    expect(body.data[0]).toMatchObject({
      id: "evt_check_9001_unit",
      repositoryId: checkout,
      occurredAt: "2026-03-10T14:09:03.000Z",
    });
    expect(body.nextCursor).toEqual(expect.any(String));

    expect(await allPages(url, 4)).toEqual([inWindow.slice(0, 4), inWindow.slice(4)]);
    expect((await allPages(url, 2)).flat()).toEqual(inWindow);
    expect(await allPages(url, 6)).toEqual([inWindow]);
  });

  it("includes events exactly on the window's start", async () => {
    // 14:23:03 minus 14 minutes is 14:09:03, the unit check's time.
    const incident = await createIncident({ startedAt: "2026-03-10T14:23:03Z", lookbackMinutes: 14 });
    const [ids] = await allPages(`${incidents}/${incident.id}/timeline`, 50);
    expect(ids?.[0]).toBe("evt_check_9001_unit");
    expect(ids).not.toContain("evt_pr_412_merged");
  });

  it("shows only the repositories the incident covers", async () => {
    const incident = await createIncident({ repositoryIds: [checkout] });
    const [ids] = await allPages(`${incidents}/${incident.id}/timeline`, 50);
    expect(ids).toEqual(inWindow.filter((id) => id !== "evt_deploy_7_docs_success"));
  });

  it("filters by kind and by one covered repository", async () => {
    const incident = await createIncident();
    const url = `${incidents}/${incident.id}/timeline`;
    expect((await allPages(`${url}?kind=deployment.status`, 50)).flat()).toEqual([
      "evt_deploy_7_docs_success",
      "evt_deploy_88_in_progress",
      "evt_deploy_88_success",
    ]);
    expect((await allPages(`${url}?repositoryId=${docs}`, 50)).flat()).toEqual(["evt_deploy_7_docs_success"]);

    const narrowed = await createIncident({ repositoryIds: [checkout] });
    const res = await ctx.call("vera", "GET", `${incidents}/${narrowed.id}/timeline?repositoryId=${docs}`);
    expect(res.statusCode).toBe(400);
    expect(res.json().error.code).toBe("invalid_request");
    expect(res.json().error.details.issues).toEqual([{ path: "repositoryId", message: "is not covered by this incident" }]);
  });

  it("follows changes to the incident and reports its version", async () => {
    const incident = await createIncident();
    const url = `${incidents}/${incident.id}/timeline`;
    const patch = await ctx.call("marco", "PATCH", `${incidents}/${incident.id}`, { version: 1, lookbackMinutes: 60 });
    expect(patch.statusCode).toBe(200);

    const res = await ctx.call("vera", "GET", url);
    expect(res.json().incident).toMatchObject({ version: 2, evidenceWindow: { from: "2026-03-10T13:23:10.000Z" } });
    expect(res.json().data.map((e: { id: string }) => e.id)).toEqual(["evt_pr_412_merged", "evt_pr_57_merged", ...inWindow]);
  });

  it("ends the window when the incident is resolved", async () => {
    // A later replayed event: on the timeline while open, gone once resolved before it.
    const late = { ...outage(acme)[7]!, id: "evt_alert_checkout_5xx_later", sourceId: "alert-later" };
    late.occurredAt = "2099-01-01T00:00:00Z";
    late.provenance = { ...late.provenance, receivedAt: "2099-01-01T00:00:01Z" };
    expect((await ctx.call("marco", "POST", `/v1/workspaces/${acme}/events`, { events: [late] })).statusCode).toBe(200);

    const incident = await createIncident();
    const url = `${incidents}/${incident.id}/timeline`;
    expect((await allPages(url, 50)).flat()).toEqual([...inWindow, "evt_alert_checkout_5xx_later"]);

    const resolved = await ctx.call("marco", "PATCH", `${incidents}/${incident.id}`, { version: 1, status: "resolved" });
    expect(resolved.statusCode).toBe(200);
    const res = await ctx.call("vera", "GET", url);
    expect(res.json().incident.evidenceWindow.to).toBe(resolved.json().data.resolvedAt);
    expect(res.json().data.map((e: { id: string }) => e.id)).toEqual(inWindow);
  });

  it("returns an empty page when the covered repositories have no events", async () => {
    const incident = await createIncident({ repositoryIds: [quietRepo] });
    const res = await ctx.call("vera", "GET", `${incidents}/${incident.id}/timeline`);
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ data: [], nextCursor: null });
  });

  it("refuses bad cursors and query parameters", async () => {
    const incident = await createIncident();
    const url = `${incidents}/${incident.id}/timeline`;
    const cursor = await ctx.call("vera", "GET", `${url}?cursor=not-a-cursor`);
    expect(cursor.statusCode).toBe(400);
    expect(cursor.json().error.code).toBe("invalid_cursor");
    for (const query of ["limit=0", "limit=201", "kind=push", "repositoryId=nope", "extra=1"]) {
      const res = await ctx.call("vera", "GET", `${url}?${query}`);
      expect(res.statusCode, query).toBe(400);
      expect(res.json().error.code, query).toBe("invalid_request");
    }
  });

  it("hides incidents from people outside the workspace", async () => {
    const incident = await createIncident();
    const url = `${incidents}/${incident.id}/timeline`;
    expect((await ctx.call(null, "GET", url)).statusCode).toBe(401);
    expect((await ctx.call("gabe", "GET", url)).statusCode).toBe(404);
    const viaGlobex = await ctx.call("gabe", "GET", `/v1/workspaces/${globex}/incidents/${incident.id}/timeline`);
    expect(viaGlobex.statusCode).toBe(404);
    expect(viaGlobex.json().error.code).toBe("incident_not_found");
    expect((await ctx.call("vera", "GET", `${incidents}/inc_missing/timeline`)).statusCode).toBe(404);
  });
});
