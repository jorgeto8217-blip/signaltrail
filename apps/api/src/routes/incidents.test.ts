import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { setup } from "../test-support.js";

let ctx = setup();
let acme: string;
let globex: string;
let acmeRepo: string;
let globexRepo: string;
let url: string;

const base = {
  title: "Checkout errors after payment-retry deploy",
  severity: "sev2",
  startedAt: "2026-03-10T14:23:10Z",
};

beforeEach(async () => {
  ({ acme, globex, acmeRepo, globexRepo } = await ctx.twoWorkspaces());
  url = `/v1/workspaces/${acme}/incidents`;
});

afterEach(async () => {
  await ctx.app.close();
  ctx = setup();
});

async function create(body: object = {}) {
  const res = await ctx.call("marco", "POST", url, { ...base, repositoryIds: [acmeRepo], ...body });
  expect(res.statusCode).toBe(201);
  return res.json().data as { id: string; version: number; status: string };
}

describe("creating incidents", () => {
  it("creates an open incident with an evidence window", async () => {
    const res = await ctx.call("marco", "POST", url, {
      ...base,
      summary: "  Error rate alert on checkout.  ",
      lookbackMinutes: 60,
      repositoryIds: [acmeRepo, acmeRepo],
    });
    expect(res.statusCode).toBe(201);
    const data = res.json().data;
    expect(data.id).toMatch(/^inc_[a-z2-7]{20}$/);
    expect(data).toMatchObject({
      title: base.title,
      summary: "Error rate alert on checkout.",
      severity: "sev2",
      status: "open",
      startedAt: "2026-03-10T14:23:10.000Z",
      mitigatedAt: null,
      resolvedAt: null,
      lookbackMinutes: 60,
      repositoryIds: [acmeRepo],
      evidenceWindow: { from: "2026-03-10T13:23:10.000Z", to: null },
      allowedStatuses: ["mitigated", "resolved"],
      createdById: "usr_marco",
      version: 1,
    });

    const detail = await ctx.call("vera", "GET", `${url}/${data.id}`);
    expect(detail.statusCode).toBe(200);
    expect(detail.json().data).toEqual(data);
  });

  it("defaults the lookback to four hours and the summary to null", async () => {
    const data = (await create()) as unknown as { lookbackMinutes: number; summary: string | null };
    expect(data).toMatchObject({ lookbackMinutes: 240, summary: null });
  });

  it("lets only maintainers and owners create incidents", async () => {
    const vera = await ctx.call("vera", "POST", url, { ...base, repositoryIds: [acmeRepo] });
    expect(vera.statusCode).toBe(403);
    const anonymous = await ctx.call(null, "POST", url, { ...base, repositoryIds: [acmeRepo] });
    expect(anonymous.statusCode).toBe(401);
    const outsider = await ctx.call("gabe", "POST", url, { ...base, repositoryIds: [acmeRepo] });
    expect(outsider.statusCode).toBe(404);
    expect(outsider.json().error.code).toBe("workspace_not_found");
  });

  it("refuses repositories that are not connected to the workspace", async () => {
    const res = await ctx.call("marco", "POST", url, { ...base, repositoryIds: [acmeRepo, globexRepo, "repo_nope"] });
    expect(res.statusCode).toBe(422);
    expect(res.json().error).toMatchObject({
      code: "invalid_incident",
      details: {
        issues: [
          { path: "repositoryIds.1", message: `${globexRepo} is not connected to this workspace` },
          { path: "repositoryIds.2", message: "repo_nope is not connected to this workspace" },
        ],
      },
    });
    expect((await ctx.call("olivia", "GET", url)).json().data).toEqual([]);
  });

  it.each([
    [{ title: "   " }],
    [{ title: "x".repeat(201) }],
    [{ summary: "" }],
    [{ severity: "critical" }],
    [{ startedAt: "2026-03-10 14:23" }],
    [{ startedAt: "2999-01-01T00:00:00Z" }],
    [{ lookbackMinutes: -1 }],
    [{ lookbackMinutes: 10081 }],
    [{ lookbackMinutes: 1.5 }],
    [{ repositoryIds: [] }],
    [{ repositoryIds: Array.from({ length: 21 }, (_, i) => `repo_r${i}`) }],
    [{ repositoryIds: ["not-a-repo"] }],
    [{ status: "resolved" }],
    [{ version: 3 }],
  ])("rejects invalid input %j", async (overrides) => {
    const res = await ctx.call("marco", "POST", url, { ...base, repositoryIds: [acmeRepo], ...overrides });
    expect(res.statusCode).toBe(400);
    expect(res.json().error.code).toBe("invalid_request");
  });

  it("accepts a start a little in the future to allow for clock skew", async () => {
    await create({ startedAt: new Date(Date.now() + 60_000).toISOString() });
  });
});

describe("reading incidents", () => {
  it("lists newest first with filters and a cursor", async () => {
    const a = await create({ startedAt: "2026-03-10T10:00:00Z", severity: "sev1" });
    const b = await create({ startedAt: "2026-03-11T10:00:00Z" });
    const c = await create({ startedAt: "2026-03-12T10:00:00Z" });
    const docs = (
      await ctx.call("olivia", "POST", `/v1/workspaces/${acme}/repositories`, { owner: "acme-demo", name: "docs" })
    ).json().data.id as string;
    const d = await create({ startedAt: "2026-03-09T10:00:00Z", repositoryIds: [docs] });

    const first = await ctx.call("vera", "GET", `${url}?limit=2`);
    expect(first.json().data.map((i: { id: string }) => i.id)).toEqual([c.id, b.id]);
    const cursor = first.json().nextCursor as string;
    const second = await ctx.call("vera", "GET", `${url}?limit=2&cursor=${cursor}`);
    expect(second.json().data.map((i: { id: string }) => i.id)).toEqual([a.id, d.id]);
    expect(second.json().nextCursor).toBeNull();

    const ids = async (query: string) =>
      (await ctx.call("vera", "GET", `${url}?${query}`)).json().data.map((i: { id: string }) => i.id);
    expect(await ids("severity=sev1")).toEqual([a.id]);
    expect(await ids(`repositoryId=${docs}`)).toEqual([d.id]);

    await ctx.call("marco", "PATCH", `${url}/${b.id}`, { version: 1, status: "resolved" });
    expect(await ids("status=resolved")).toEqual([b.id]);
    expect(await ids("status=open")).toEqual([c.id, a.id, d.id]);
  });

  it("orders incidents that started at the same moment by ID", async () => {
    const created = [await create(), await create(), await create()];
    const listed = (await ctx.call("vera", "GET", url)).json().data.map((i: { id: string }) => i.id);
    expect(listed).toEqual(created.map((i) => i.id).sort().reverse());

    const page = await ctx.call("vera", "GET", `${url}?limit=1`);
    const rest = await ctx.call("vera", "GET", `${url}?cursor=${page.json().nextCursor}`);
    expect(rest.json().data.map((i: { id: string }) => i.id)).toEqual(listed.slice(1));
  });

  it.each(["cursor=nope", `cursor=${Buffer.from('["2026-03-10", "inc_x"]').toString("base64url")}`])(
    "rejects a cursor it did not issue (%s)",
    async (query) => {
      const res = await ctx.call("vera", "GET", `${url}?${query}`);
      expect(res.statusCode).toBe(400);
      expect(res.json().error.code).toBe("invalid_cursor");
    },
  );

  it.each(["limit=0", "limit=101", "status=closed", "severity=sev5", "repositoryId=x", "extra=1"])(
    "rejects invalid query %s",
    async (query) => {
      const res = await ctx.call("vera", "GET", `${url}?${query}`);
      expect(res.statusCode).toBe(400);
      expect(res.json().error.code).toBe("invalid_request");
    },
  );

  it("does not show one workspace's incidents to another", async () => {
    const incident = await create();
    const globexUrl = `/v1/workspaces/${globex}/incidents`;
    await ctx.call("gabe", "POST", globexUrl, { ...base, repositoryIds: [globexRepo] });

    const viaOwnWorkspace = await ctx.call("gabe", "GET", `${globexUrl}/${incident.id}`);
    expect(viaOwnWorkspace.statusCode).toBe(404);
    expect(viaOwnWorkspace.json().error.code).toBe("incident_not_found");
    const patch = await ctx.call("gabe", "PATCH", `${globexUrl}/${incident.id}`, { version: 1, status: "resolved" });
    expect(patch.statusCode).toBe(404);
    expect((await ctx.store.findIncident(acme, incident.id))?.status).toBe("open");

    const viaForeignWorkspace = await ctx.call("gabe", "GET", `${url}/${incident.id}`);
    expect(viaForeignWorkspace.statusCode).toBe(404);
    expect(viaForeignWorkspace.json().error.code).toBe("workspace_not_found");

    expect((await ctx.call("gabe", "GET", globexUrl)).json().data).toHaveLength(1);
    expect((await ctx.call("olivia", "GET", url)).json().data).toHaveLength(1);
    expect((await ctx.call("olivia", "GET", `${url}/inc_missing`)).statusCode).toBe(404);
    expect((await ctx.call("olivia", "GET", `${url}/not-an-id`)).statusCode).toBe(404);
  });
});

describe("updating incidents", () => {
  it("moves through the lifecycle and bumps the version on every change", async () => {
    const incident = await create();
    const at = `${url}/${incident.id}`;

    const mitigated = await ctx.call("marco", "PATCH", at, { version: 1, status: "mitigated", severity: "sev1" });
    expect(mitigated.statusCode).toBe(200);
    expect(mitigated.json()).toMatchObject({
      changed: true,
      data: { status: "mitigated", severity: "sev1", version: 2, resolvedAt: null, allowedStatuses: ["open", "resolved"] },
    });
    expect(mitigated.json().data.mitigatedAt).not.toBeNull();

    const resolved = (await ctx.call("olivia", "PATCH", at, { version: 2, status: "resolved" })).json().data;
    expect(resolved).toMatchObject({ status: "resolved", version: 3, allowedStatuses: ["open"] });
    expect(resolved.evidenceWindow.to).toBe(resolved.resolvedAt);

    const reopened = (await ctx.call("marco", "PATCH", at, { version: 3, status: "open" })).json().data;
    expect(reopened).toMatchObject({ status: "open", mitigatedAt: null, resolvedAt: null, version: 4 });
  });

  it("refuses a stale version and returns the stored incident", async () => {
    const incident = await create();
    const at = `${url}/${incident.id}`;
    await ctx.call("marco", "PATCH", at, { version: 1, title: "Checkout 500s" });

    const stale = await ctx.call("olivia", "PATCH", at, { version: 1, severity: "sev4" });
    expect(stale.statusCode).toBe(409);
    expect(stale.json().error).toMatchObject({
      code: "stale_version",
      details: { current: { title: "Checkout 500s", severity: "sev2", version: 2 } },
    });
    expect((await ctx.store.findIncident(acme, incident.id))?.severity).toBe("sev2");
  });

  it("refuses moves the lifecycle does not allow", async () => {
    const incident = await create();
    const at = `${url}/${incident.id}`;
    await ctx.call("marco", "PATCH", at, { version: 1, status: "resolved" });

    const res = await ctx.call("marco", "PATCH", at, { version: 2, status: "mitigated", title: "ignored" });
    expect(res.statusCode).toBe(409);
    expect(res.json().error).toMatchObject({
      code: "invalid_transition",
      details: { from: "resolved", to: "mitigated", allowed: ["open"] },
    });
    expect(await ctx.store.findIncident(acme, incident.id)).toMatchObject({ title: base.title, version: 2 });
  });

  it("treats a repeated request as unchanged and keeps the version", async () => {
    const incident = await create();
    const at = `${url}/${incident.id}`;
    const first = await ctx.call("marco", "PATCH", at, { version: 1, status: "mitigated" });
    const repeat = await ctx.call("marco", "PATCH", at, { version: 2, status: "mitigated" });
    expect(repeat.statusCode).toBe(200);
    expect(repeat.json()).toEqual({ changed: false, data: first.json().data });
  });

  it("changes the repositories in scope, refusing ones from other workspaces", async () => {
    const incident = await create();
    const at = `${url}/${incident.id}`;
    const docs = (
      await ctx.call("olivia", "POST", `/v1/workspaces/${acme}/repositories`, { owner: "acme-demo", name: "docs" })
    ).json().data.id as string;

    const foreign = await ctx.call("marco", "PATCH", at, { version: 1, repositoryIds: [globexRepo] });
    expect(foreign.statusCode).toBe(422);
    expect(foreign.json().error.code).toBe("invalid_incident");

    const updated = await ctx.call("marco", "PATCH", at, { version: 1, repositoryIds: [docs, acmeRepo] });
    expect(updated.json().data).toMatchObject({ repositoryIds: [acmeRepo, docs].sort(), version: 2 });

    const narrowed = await ctx.call("marco", "PATCH", at, { version: 2, repositoryIds: [docs] });
    expect(narrowed.json().data.repositoryIds).toEqual([docs]);
  });

  it("keeps repositories an incident covers connected", async () => {
    await create();
    const del = await ctx.call("olivia", "DELETE", `/v1/workspaces/${acme}/repositories/${acmeRepo}`);
    expect(del.statusCode).toBe(409);
    expect(del.json().error.code).toBe("repository_has_events");
  });

  it("lets viewers read but not change incidents", async () => {
    const incident = await create();
    const res = await ctx.call("vera", "PATCH", `${url}/${incident.id}`, { version: 1, status: "resolved" });
    expect(res.statusCode).toBe(403);
  });

  it.each([
    [{ status: "mitigated" }],
    [{ version: 1 }],
    [{ version: 0, title: "x" }],
    [{ version: 1, startedAt: "2026-03-10T14:00:00Z" }],
    [{ version: 1, createdById: "usr_vera" }],
    [{ version: 1, status: "closed" }],
    [{ version: 1, summary: "" }],
  ])("rejects invalid update %j", async (body) => {
    const incident = await create();
    const res = await ctx.call("marco", "PATCH", `${url}/${incident.id}`, body);
    expect(res.statusCode).toBe(400);
    expect(res.json().error.code).toBe("invalid_request");
  });

  it("clears the summary with null", async () => {
    const incident = await create({ summary: "first notes" });
    const res = await ctx.call("marco", "PATCH", `${url}/${incident.id}`, { version: 1, summary: null });
    expect(res.json().data).toMatchObject({ summary: null, version: 2 });
  });
});
