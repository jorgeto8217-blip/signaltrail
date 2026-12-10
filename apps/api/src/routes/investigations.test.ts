import { readFileSync } from "node:fs";
import type { NormalizedEvent } from "@signaltrail/contracts";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { MAX_EVIDENCE_ITEMS, type EvidencePack } from "../investigator/evidence.js";
import { MockInvestigator, type InvestigationReport, type Investigator } from "../investigator/mock.js";
import { setup } from "../test-support.js";

const fixture = JSON.parse(
  readFileSync(new URL("../../../../packages/contracts/fixtures/checkout-outage.json", import.meta.url), "utf8"),
) as { events: NormalizedEvent[] };

const outage = (workspaceId: string): NormalizedEvent[] =>
  structuredClone(fixture.events).map((e) => ({ ...e, workspaceId }));

let ctx = setup();
let acme: string;
let globex: string;
let globexRepo: string;
let checkout: string;
let docs: string;
let incidents: string;

beforeEach(async () => {
  ({ acme, globex, globexRepo } = await ctx.twoWorkspaces());
  const connect = async (name: string) =>
    (await ctx.call("olivia", "POST", `/v1/workspaces/${acme}/repositories`, { owner: "acme-demo", name })).json()
      .data.id as string;
  checkout = await connect("checkout-service");
  docs = await connect("storefront-docs");
  expect((await ctx.call("marco", "POST", `/v1/workspaces/${acme}/events`, { events: outage(acme) })).statusCode).toBe(200);
  incidents = `/v1/workspaces/${acme}/incidents`;
});

afterEach(async () => {
  await ctx.app.close();
  ctx = setup();
});

async function createIncident(body: object = {}) {
  const res = await ctx.call("marco", "POST", incidents, {
    title: "Checkout errors",
    severity: "sev2",
    startedAt: "2026-03-10T14:23:10Z",
    repositoryIds: [checkout, docs],
    ...body,
  });
  expect(res.statusCode).toBe(201);
  return res.json().data as { id: string; version: number };
}

type Run = {
  id: string;
  incidentVersion: number;
  investigator: { name: string; version: number };
  evidenceDigest: string;
  evidence: { items: { id: string }[]; correlations: { strength: string }[]; incident: { version: number } };
  report: {
    summary: string;
    findings: { type: string; evidenceIds: string[] }[];
    suggestedChecks: { id: string; title: string; evidenceIds: string[] }[];
    caveats: string[];
  };
  requestedById: string;
};

describe("investigations", () => {
  it("runs the mock investigator over the bounded evidence and stores the run", async () => {
    const incident = await createIncident();
    const res = await ctx.call("marco", "POST", `${incidents}/${incident.id}/investigations`, {});
    expect(res.statusCode).toBe(201);
    const { data: run, reused } = res.json() as { data: Run; reused: boolean };
    expect(reused).toBe(false);
    expect(run.id).toMatch(/^inv_[a-z2-7]{20}$/);
    expect(run).toMatchObject({ incidentVersion: 1, investigator: { name: "mock", version: 1 }, requestedById: "usr_marco" });
    expect(run.evidenceDigest).toMatch(/^[0-9a-f]{64}$/);
    expect(run.evidence.items.map((i) => i.id)).toEqual(fixture.events.map((e) => e.id));
    expect(run.evidence.correlations.map((c) => c.strength)).toEqual(["exact_commit", "exact_commit", "time_only", "time_only"]);

    const packIds = new Set(run.evidence.items.map((i) => i.id));
    for (const cited of [...run.report.findings, ...run.report.suggestedChecks]) {
      for (const id of cited.evidenceIds) expect(packIds.has(id)).toBe(true);
    }
    expect(run.report.findings.filter((f) => f.type === "hypothesis")).toHaveLength(1);
    expect(run.report.suggestedChecks.map((c) => c.title)).toEqual([
      "Compare error rates before and after deployment deployment-88",
      "Review the failed check on commit 3f9c2a7",
      "Read the diff of PR #412",
    ]);
    expect(run.report.caveats.join(" ")).toMatch(/not proof of cause/);

    const detail = await ctx.call("vera", "GET", `${incidents}/${incident.id}/investigations/${run.id}`);
    expect(detail.statusCode).toBe(200);
    const { review, ...stored } = detail.json().data as Run & { review: { counts: object } };
    expect(stored).toEqual(run);
    expect(review.counts).toEqual({ pending: 3, accepted: 0, rejected: 0 });
  });

  it("reuses the stored run for the same incident version and evidence", async () => {
    const incident = await createIncident();
    const url = `${incidents}/${incident.id}/investigations`;
    const first = (await ctx.call("marco", "POST", url, {})).json().data as Run;
    const again = await ctx.call("olivia", "POST", url, { investigator: "mock" });
    expect(again.statusCode).toBe(200);
    expect(again.json()).toMatchObject({ reused: true, data: { id: first.id, requestedById: "usr_marco" } });

    // New evidence gives a new run; so does a change to the incident.
    const late = structuredClone(fixture.events.at(-1)!) as NormalizedEvent;
    Object.assign(late, { workspaceId: acme, id: "evt_alert_late", sourceId: "late-1", occurredAt: "2026-03-10T14:30:00Z" });
    expect((await ctx.call("marco", "POST", `/v1/workspaces/${acme}/events`, { events: [late] })).statusCode).toBe(200);
    const second = await ctx.call("marco", "POST", url, {});
    expect(second.statusCode).toBe(201);
    expect((second.json().data as Run).evidenceDigest).not.toBe(first.evidenceDigest);

    expect((await ctx.call("marco", "PATCH", `${incidents}/${incident.id}`, { version: 1, severity: "sev1" })).statusCode).toBe(200);
    const third = await ctx.call("marco", "POST", url, {});
    expect(third.statusCode).toBe(201);
    expect(third.json().data).toMatchObject({ incidentVersion: 2, evidence: { incident: { version: 2 } } });

    const list = await ctx.call("vera", "GET", url);
    expect(list.statusCode).toBe(200);
    const items = list.json().data as { id: string; incidentVersion: number; counts: object; summary: string }[];
    expect(items.map((r) => r.id)).toEqual([third.json().data.id, second.json().data.id, first.id]);
    expect(items[2]).toMatchObject({ counts: { evidenceItems: 8, findings: 7, suggestedChecks: 3 } });
    expect(items[2]).not.toHaveProperty("evidence");
    expect((await ctx.call("vera", "GET", `${url}?limit=1`)).json().data).toHaveLength(1);
  });

  it("bounds the evidence pack on a busy window", async () => {
    const incident = await createIncident();
    const busy: NormalizedEvent[] = Array.from({ length: 120 }, (_, i) => ({
      ...structuredClone(fixture.events[2]!),
      workspaceId: acme,
      id: `evt_busy_${i}`,
      sourceId: `busy-${i}`,
      commitSha: "c".repeat(40),
      occurredAt: new Date(Date.parse("2026-03-10T12:00:00Z") + i * 60_000).toISOString().replace(".000Z", "Z"),
    })) as NormalizedEvent[];
    expect((await ctx.call("marco", "POST", `/v1/workspaces/${acme}/events`, { events: busy })).statusCode).toBe(200);
    const run = (await ctx.call("marco", "POST", `${incidents}/${incident.id}/investigations`, {})).json().data as Run & {
      evidence: { omitted: { events: number } };
    };
    expect(run.evidence.items).toHaveLength(MAX_EVIDENCE_ITEMS);
    expect(run.evidence.omitted.events).toBe(128 - MAX_EVIDENCE_ITEMS);
    // Every rule-cited event of the outage made it in.
    for (const e of fixture.events) expect(run.evidence.items.map((i) => i.id)).toContain(e.id);
  });

  it("enforces roles, tenancy and input rules", async () => {
    const incident = await createIncident();
    const url = `${incidents}/${incident.id}/investigations`;
    expect((await ctx.call("vera", "POST", url, {})).statusCode).toBe(403);
    expect((await ctx.call(null, "POST", url, {})).statusCode).toBe(401);
    expect((await ctx.call("gabe", "POST", url, {})).json().error.code).toBe("workspace_not_found");
    expect((await ctx.call("marco", "POST", url, { investigator: "gpt" })).statusCode).toBe(400);
    expect((await ctx.call("marco", "POST", url, { extra: true })).statusCode).toBe(400);
    expect((await ctx.call("marco", "POST", `${incidents}/inc_missing/investigations`, {})).json().error.code).toBe(
      "incident_not_found",
    );
    expect((await ctx.call("vera", "GET", `${url}?limit=0`)).statusCode).toBe(400);
    expect((await ctx.call("vera", "GET", `${url}?cursor=x`)).statusCode).toBe(400);

    const run = (await ctx.call("marco", "POST", url, {})).json().data as Run;
    expect((await ctx.call("vera", "GET", `${url}/inv_missing`)).json().error.code).toBe("investigation_not_found");
    expect((await ctx.call("vera", "GET", `${url}/not-an-id`)).statusCode).toBe(404);

    // Another incident of the same workspace cannot reach this run.
    const other = await createIncident({ title: "Other" });
    expect((await ctx.call("vera", "GET", `${incidents}/${other.id}/investigations/${run.id}`)).statusCode).toBe(404);
    // Another workspace cannot reach it either.
    const globexIncident = (
      await ctx.call("gabe", "POST", `/v1/workspaces/${globex}/incidents`, {
        title: "Payments",
        severity: "sev3",
        startedAt: "2026-03-10T14:23:10Z",
        repositoryIds: [globexRepo],
      })
    ).json().data.id as string;
    const foreign = await ctx.call("gabe", "GET", `/v1/workspaces/${globex}/incidents/${globexIncident}/investigations/${run.id}`);
    expect(foreign.json().error.code).toBe("investigation_not_found");
    expect((await ctx.call("gabe", "GET", `${url}/${run.id}`)).statusCode).toBe(404);
  });
});

/** Wraps the mock and lets a test rewrite its report, like a model that misbehaves. */
class TamperingInvestigator implements Investigator {
  readonly name = "mock";
  readonly version = 1;
  private readonly inner = new MockInvestigator();
  constructor(private readonly tamper: (report: InvestigationReport, pack: EvidencePack) => unknown) {}
  async investigate(pack: EvidencePack): Promise<InvestigationReport> {
    return this.tamper(await this.inner.investigate(pack), pack) as InvestigationReport;
  }
}

describe("investigation citation validation", () => {
  async function runWith(tamper: (report: InvestigationReport, pack: EvidencePack) => unknown) {
    await ctx.app.close();
    ctx = setup({ investigators: { mock: new TamperingInvestigator(tamper) } });
    ({ acme, globex, globexRepo } = await ctx.twoWorkspaces());
    const connect = async (name: string) =>
      (await ctx.call("olivia", "POST", `/v1/workspaces/${acme}/repositories`, { owner: "acme-demo", name })).json()
        .data.id as string;
    checkout = await connect("checkout-service");
    docs = await connect("storefront-docs");
    await ctx.call("marco", "POST", `/v1/workspaces/${acme}/events`, { events: outage(acme) });
    incidents = `/v1/workspaces/${acme}/incidents`;
    const incident = await createIncident();
    const url = `${incidents}/${incident.id}/investigations`;
    return { url, res: await ctx.call("marco", "POST", url, {}) };
  }

  it("rejects a report with an unknown evidence ID and stores nothing", async () => {
    const { url, res } = await runWith((report) => {
      report.findings[0]!.evidenceIds.push("evt_not_in_this_incident");
      return report;
    });
    expect(res.statusCode).toBe(502);
    expect(res.json().error).toEqual({
      code: "invalid_investigation_report",
      message: expect.stringMatching(/was not stored/),
      details: {
        investigator: { name: "mock", version: 1 },
        issues: [
          {
            code: "unknown_evidence_id",
            path: "findings.0.evidenceIds.1",
            message: expect.any(String),
            evidenceId: "evt_not_in_this_incident",
          },
        ],
        issuesOmitted: 0,
      },
    });
    expect((await ctx.call("vera", "GET", url)).json().data).toEqual([]);
  });

  it("rejects citations of another workspace's events", async () => {
    const { res } = await runWith((report) => {
      report.suggestedChecks[0]!.evidenceIds = ["evt_globex_payments_1"];
      return report;
    });
    expect(res.json().error.details.issues).toMatchObject([
      { code: "unknown_evidence_id", path: "suggestedChecks.0.evidenceIds.0" },
    ]);
  });

  it("rejects malformed reports and keeps extra fields out of storage", async () => {
    const { url, res } = await runWith((report) => ({ ...report, rootCause: "deployment-88" }));
    expect(res.statusCode).toBe(502);
    expect(res.json().error.details.issues).toMatchObject([{ code: "invalid_shape" }]);
    expect((await ctx.call("vera", "GET", url)).json().data).toEqual([]);
  });

  it("stores a valid report as returned", async () => {
    const { res } = await runWith((report) => report);
    expect(res.statusCode).toBe(201);
    expect(res.json().data.report.findings.length).toBeGreaterThan(0);
  });
});
