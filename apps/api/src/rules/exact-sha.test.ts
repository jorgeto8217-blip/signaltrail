import { readFileSync } from "node:fs";
import type { NormalizedEvent } from "@signaltrail/contracts";
import { describe, expect, it } from "vitest";
import type { EventRecord } from "../store/types.js";
import {
  CORRELATION_CAVEAT,
  EXACT_SHA_RULE,
  commitKey,
  correlateByExactSha,
  deploymentCommits,
  type EvidenceWindow,
  type SameCommitEvents,
} from "./exact-sha.js";

const fixture = JSON.parse(
  readFileSync(new URL("../../../../packages/contracts/fixtures/checkout-outage.json", import.meta.url), "utf8"),
) as { events: NormalizedEvent[] };

const REPO: Record<string, string> = { "checkout-service": "repo_checkout", "storefront-docs": "repo_docs" };
const CHECKOUT_SHA = "3f9c2a7e1b4d8c06a5e2f7b9d1c3e4a6b8f0d2c1";
const DOCS_SHA = "a1b2c3d4e5f60718293a4b5c6d7e8f9012345678";

const records = (events: NormalizedEvent[] = structuredClone(fixture.events)): EventRecord[] =>
  events.map((event) => ({ event, repositoryId: REPO[event.repository.name]!, recordedAt: new Date(0) }));

/** What the route does: read the same-commit events from the given records. */
function run(all: EventRecord[], window: EvidenceWindow, cap = 1000) {
  const deploymentStatuses = all.filter((r) => r.event.kind === "deployment.status");
  const sameCommit = new Map<string, SameCommitEvents>();
  for (const { repositoryId, commitSha } of deploymentCommits(deploymentStatuses)) {
    const events = all.filter((r) => r.repositoryId === repositoryId && r.event.commitSha === commitSha);
    sameCommit.set(commitKey(repositoryId, commitSha), { events: events.slice(0, cap), truncated: events.length > cap });
  }
  return correlateByExactSha({ deploymentStatuses, sameCommit, window });
}

const wide: EvidenceWindow = { from: new Date("2026-03-10T10:23:10Z"), to: null };
const narrow: EvidenceWindow = { from: new Date("2026-03-10T14:08:10Z"), to: null };

describe("exact-SHA rule", () => {
  it("links the checkout deployment to the PR and checks of the same commit", () => {
    const result = run(records(), wide);
    expect(result.map((c) => c.deployment.deploymentId)).toEqual(["deployment-7", "deployment-88"]);

    const checkout = result[1]!;
    expect(checkout).toMatchObject({
      rule: "exact_sha",
      ruleVersion: 1,
      strength: "exact_commit",
      repositoryId: "repo_checkout",
      commitSha: CHECKOUT_SHA,
      deployment: {
        deploymentId: "deployment-88",
        environment: "production",
        latestState: "success",
        firstStatusAt: "2026-03-10T14:15:30.000Z",
        lastStatusAt: "2026-03-10T14:18:45.000Z",
        statusEventIds: ["evt_deploy_88_in_progress", "evt_deploy_88_success"],
        adverse: false,
      },
      sameCommitOutsideWindow: 0,
      matchesTruncated: false,
    });
    expect(checkout.matches).toEqual([
      {
        eventId: "evt_pr_412_merged",
        kind: "pull_request.merged",
        relation: "merged_pull_request",
        occurredAt: "2026-03-10T14:02:11.000Z",
        adverse: false,
        label: "PR #412",
        summary: 'PR #412 "Retry card authorization on gateway timeout" merged into main',
      },
      expect.objectContaining({ eventId: "evt_check_9001_unit", relation: "check_run", adverse: false }),
      expect.objectContaining({
        eventId: "evt_check_9002_integration",
        label: "payment-gateway-integration",
        adverse: true,
        summary: "check payment-gateway-integration completed: failure",
      }),
    ]);
    expect(checkout.evidenceIds).toEqual([
      "evt_deploy_88_in_progress",
      "evt_deploy_88_success",
      "evt_pr_412_merged",
      "evt_check_9001_unit",
      "evt_check_9002_integration",
    ]);
    expect(checkout.explanation).toBe(
      "Deployment deployment-88 to production (latest state: success) ran commit 3f9c2a7, the same commit as PR #412 and 2 check runs (1 failed) in the evidence window.",
    );
  });

  it("never links across commits or repositories, and never cites the alert", () => {
    const [docs, checkout] = run(records(), wide);
    expect(docs!.commitSha).toBe(DOCS_SHA);
    expect(docs!.matches.map((m) => m.eventId)).toEqual(["evt_pr_57_merged"]);
    for (const c of [docs!, checkout!]) {
      expect(c.evidenceIds).not.toContain("evt_alert_checkout_5xx");
    }
    expect(checkout!.evidenceIds).not.toContain("evt_pr_57_merged");
  });

  it("does not match a commit by prefix or by a SHA that differs in one character", () => {
    const events = structuredClone(fixture.events);
    const pr = events.find((e) => e.id === "evt_pr_412_merged")!;
    pr.commitSha = `${CHECKOUT_SHA.slice(0, 39)}0`;
    const checkout = run(records(events), wide)[1]!;
    expect(checkout.matches.map((m) => m.eventId)).not.toContain("evt_pr_412_merged");
  });

  it("cites only events inside the window and counts the rest", () => {
    const checkout = run(records(), narrow)[1]!;
    expect(checkout.matches.map((m) => m.eventId)).toEqual(["evt_check_9001_unit", "evt_check_9002_integration"]);
    expect(checkout.sameCommitOutsideWindow).toBe(1);
    expect(checkout.explanation).toContain("1 more same-commit event is outside the window and not cited; widen the lookback to include it.");
  });

  it("ignores deployments whose statuses all lie outside the window", () => {
    const closed: EvidenceWindow = { from: new Date("2026-03-10T13:00:00Z"), to: new Date("2026-03-10T14:15:00Z") };
    const result = run(records(), closed);
    expect(result.map((c) => c.deployment.deploymentId)).toEqual(["deployment-7"]);
  });

  it("counts other statuses of the same deployment outside the window, not as other deployments", () => {
    const window: EvidenceWindow = { from: new Date("2026-03-10T14:16:00Z"), to: null };
    const checkout = run(records(), window).find((c) => c.repositoryId === "repo_checkout")!;
    expect(checkout.deployment.statusEventIds).toEqual(["evt_deploy_88_success"]);
    expect(checkout.matches).toEqual([]);
    // The in-progress status, the PR and both checks.
    expect(checkout.sameCommitOutsideWindow).toBe(4);
    expect(checkout.explanation).toMatch(/no other event in the evidence window has this commit/);
    expect(checkout.explanation).toContain("4 more same-commit events are outside the window");
  });

  it("links a staging deployment of the same commit and flags failed deployments", () => {
    const events = structuredClone(fixture.events);
    const template = events.find((e) => e.id === "evt_deploy_88_success")!;
    if (template.kind !== "deployment.status") throw new Error("fixture changed");
    events.push({
      ...template,
      id: "evt_deploy_86_failure",
      sourceId: "deployment-86-status-failure",
      occurredAt: "2026-03-10T14:12:00Z",
      data: { deploymentId: "deployment-86", environment: "staging", state: "failure" },
    });
    const result = run(records(events), wide);
    const staging = result.find((c) => c.deployment.deploymentId === "deployment-86")!;
    const prod = result.find((c) => c.deployment.deploymentId === "deployment-88")!;
    expect(staging.deployment.adverse).toBe(true);
    expect(prod.matches.at(-1)).toMatchObject({
      eventId: "evt_deploy_86_failure",
      relation: "other_deployment",
      label: "deployment-86",
      adverse: true,
    });
    expect(prod.explanation).toContain("and 1 other deployment in the evidence window");
  });

  it("reports a truncated same-commit lookup", () => {
    const checkout = run(records(), wide, 2)[1]!;
    expect(checkout.matchesTruncated).toBe(true);
    expect(checkout.explanation).toMatch(/may be incomplete/);
  });

  it("gives the same result whatever order the events arrive in", () => {
    const all = records();
    const expected = run(all, wide);
    expect(run([...all].reverse(), wide)).toEqual(expected);
    expect(run([all[5]!, all[0]!, all[7]!, all[2]!, all[6]!, all[1]!, all[4]!, all[3]!], wide)).toEqual(expected);
  });

  it("describes itself without claiming a cause", () => {
    expect(EXACT_SHA_RULE).toMatchObject({ id: "exact_sha", version: 1 });
    expect(CORRELATION_CAVEAT).toMatch(/not that a change caused the incident/);
    for (const c of run(records(), wide)) expect(c.explanation).not.toMatch(/caus/i);
  });
});
