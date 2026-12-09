import { readFileSync } from "node:fs";
import type { NormalizedEvent } from "@signaltrail/contracts";
import { describe, expect, it } from "vitest";
import type { EventRecord } from "../store/types.js";
import type { EvidenceWindow } from "./exact-sha.js";
import { MAX_ALERTS_PER_DEPLOYMENT, TIME_WINDOW_RULE, correlateByTimeWindow } from "./time-window.js";

const fixture = JSON.parse(
  readFileSync(new URL("../../../../packages/contracts/fixtures/checkout-outage.json", import.meta.url), "utf8"),
) as { events: NormalizedEvent[] };

const REPO: Record<string, string> = { "checkout-service": "repo_checkout", "storefront-docs": "repo_docs" };

const records = (events: NormalizedEvent[] = structuredClone(fixture.events)): EventRecord[] =>
  events.map((event) => ({ event, repositoryId: REPO[event.repository.name]!, recordedAt: new Date(0) }));

const startedAt = new Date("2026-03-10T14:23:10Z");
const wide: EvidenceWindow = { from: new Date("2026-03-10T10:23:10Z"), to: null };

function run(all: EventRecord[], options: { window?: EvidenceWindow; start?: Date; proximityMinutes?: number } = {}) {
  return correlateByTimeWindow({
    deploymentStatuses: all.filter((r) => r.event.kind === "deployment.status"),
    alerts: all.filter((r) => r.event.kind === "alert.triggered"),
    window: options.window ?? wide,
    startedAt: options.start ?? startedAt,
    ...(options.proximityMinutes === undefined ? {} : { proximityMinutes: options.proximityMinutes }),
  });
}

function alertAt(id: string, occurredAt: string, repo = "checkout-service"): NormalizedEvent {
  const alert = structuredClone(fixture.events.find((e) => e.kind === "alert.triggered")!);
  return { ...alert, id, sourceId: id, occurredAt, repository: { owner: "acme-demo", name: repo } };
}

describe("time-window rule", () => {
  it("associates both fixture deployments with the incident and the alert after them", () => {
    const result = run(records());
    expect(result.map((c) => [c.repositoryId, c.deployment.deploymentId, c.secondsBeforeStart])).toEqual([
      ["repo_docs", "deployment-7", 550],
      ["repo_checkout", "deployment-88", 460],
    ]);
    const checkout = result[1]!;
    expect(checkout).toMatchObject({
      rule: "time_window",
      ruleVersion: 1,
      strength: "time_only",
      parameters: { proximityMinutes: 60 },
      alertsTruncated: 0,
      evidenceIds: ["evt_deploy_88_in_progress", "evt_deploy_88_success", "evt_alert_checkout_5xx"],
    });
    expect(checkout.followingAlerts).toEqual([
      {
        eventId: "evt_alert_checkout_5xx",
        occurredAt: "2026-03-10T14:23:10.000Z",
        secondsAfterDeployment: 460,
        sameRepository: true,
        severity: "critical",
        label: "checkout-api (critical)",
        summary: "Checkout 5xx rate above 5% for 3 minutes",
      },
    ]);
    expect(checkout.explanation).toBe(
      "Deployment deployment-88 to production (commit 3f9c2a7, latest state: success) started 7 minutes 40 seconds before the incident; 1 alert fired within 60 minutes after it. They are only close in time; nothing here links the deployment to the incident.",
    );
    expect(result[0]!.followingAlerts[0]!.sameRepository).toBe(false);
    expect(result[0]!.explanation).toContain("(1 from another repository)");
    expect(TIME_WINDOW_RULE.description).toMatch(/Time only/);
  });

  it("never claims a cause", () => {
    for (const c of run(records())) {
      expect(c.explanation).not.toMatch(/\bcaus/i);
      expect(c.explanation).toMatch(/only close in time/);
    }
  });

  it("respects the proximity bound inclusively", () => {
    expect(run(records(), { proximityMinutes: 7 }).map((c) => c.deployment.deploymentId)).toEqual([]);
    // deployment-88 began exactly 460 s before the start; 460 s is not a whole minute, so 8 minutes includes it.
    expect(run(records(), { proximityMinutes: 8 }).map((c) => c.deployment.deploymentId)).toEqual(["deployment-88"]);
    const exact = run(records(), { start: new Date("2026-03-10T14:25:30Z"), proximityMinutes: 10 });
    expect(exact.map((c) => [c.deployment.deploymentId, c.secondsBeforeStart])).toEqual([["deployment-88", 600]]);
  });

  it("leaves out deployments that began after the incident started", () => {
    const early = new Date("2026-03-10T14:15:00Z");
    expect(run(records(), { start: early }).map((c) => c.deployment.deploymentId)).toEqual(["deployment-7"]);
  });

  it("only uses events inside the evidence window", () => {
    // From 14:15:00 deployment-7 (14:14:00) is outside; the alert at 14:23:10 stays.
    const window = { from: new Date("2026-03-10T14:15:00Z"), to: null };
    const result = run(records(), { window });
    expect(result.map((c) => c.deployment.deploymentId)).toEqual(["deployment-88"]);
    const closed = run(records(), { window: { from: wide.from, to: new Date("2026-03-10T14:20:00Z") } });
    expect(closed.find((c) => c.deployment.deploymentId === "deployment-88")!.followingAlerts).toEqual([]);
    expect(closed[0]!.explanation).not.toMatch(/alert/);
  });

  it("cites alerts within the proximity after the deployment only, capped per deployment", () => {
    const extra = [
      alertAt("evt_alert_before", "2026-03-10T14:15:00Z"),
      alertAt("evt_alert_late", "2026-03-10T15:16:00Z"),
      ...Array.from({ length: MAX_ALERTS_PER_DEPLOYMENT + 2 }, (_, i) =>
        alertAt(`evt_alert_more_${String(i).padStart(2, "0")}`, "2026-03-10T14:30:00Z"),
      ),
    ];
    const result = run(records([...structuredClone(fixture.events), ...extra]));
    const checkout = result.find((c) => c.deployment.deploymentId === "deployment-88")!;
    expect(checkout.followingAlerts).toHaveLength(MAX_ALERTS_PER_DEPLOYMENT);
    expect(checkout.alertsTruncated).toBe(3);
    const ids = checkout.followingAlerts.map((a) => a.eventId);
    expect(ids).not.toContain("evt_alert_before");
    expect(ids).not.toContain("evt_alert_late");
    expect(checkout.explanation).toContain("3 more not listed.");
  });

  it("is deterministic regardless of input order", () => {
    const shuffled = records().reverse();
    expect(run(shuffled)).toEqual(run(records()));
  });
});
