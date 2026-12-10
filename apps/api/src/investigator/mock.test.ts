import { describe, expect, it } from "vitest";
import type { EvidenceItem, EvidencePack, PackCorrelation } from "./evidence.js";
import { MAX_ADVERSE_OBSERVATIONS, MockInvestigator, REPORT_CAVEATS } from "./mock.js";

const sha = "3f9c2a7".padEnd(40, "0");

function item(id: string, kind: EvidenceItem["kind"], summary: string, adverse: boolean, secondsFromStart = -300): EvidenceItem {
  return {
    id,
    kind,
    repositoryId: "repo_checkout",
    occurredAt: new Date(Date.UTC(2026, 2, 10, 14, 23, 10) + secondsFromStart * 1000).toISOString(),
    commitSha: kind === "alert.triggered" ? null : sha,
    secondsFromStart,
    adverse,
    summary,
    reasons: ["near_start"],
  };
}

function correlation(strength: PackCorrelation["strength"], evidenceIds: string[], deploymentId = "deployment-88"): PackCorrelation {
  return {
    rule: strength === "exact_commit" ? "exact_sha" : "time_window",
    ruleVersion: 1,
    strength,
    repositoryId: "repo_checkout",
    commitSha: sha,
    deploymentId,
    explanation: `explanation for ${deploymentId}`,
    evidenceIds,
    evidenceOmitted: 0,
  };
}

function pack(items: EvidenceItem[], correlations: PackCorrelation[]): EvidencePack {
  return {
    policy: { id: "evidence_selection", version: 1 },
    incident: {
      id: "inc_demo",
      version: 1,
      severity: "sev2",
      status: "open",
      startedAt: "2026-03-10T14:23:10.000Z",
      evidenceWindow: { from: "2026-03-10T10:23:10.000Z", to: null },
    },
    limits: { maxItems: 40, maxCandidates: 1000, maxCorrelations: 10 },
    items,
    correlations,
    omitted: { events: 2, byKind: { "check_run.completed": 2 }, correlations: 0, candidatesTruncated: false },
  };
}

const outage = [
  item("evt_pr_412_merged", "pull_request.merged", 'PR #412 "Retry card authorization" by dev merged into main (commit 3f9c2a7)', false, -1259),
  item("evt_check_9002_integration", "check_run.completed", "Check payment-gateway-integration completed: failure (commit 3f9c2a7)", true, -703),
  item("evt_deploy_88_in_progress", "deployment.status", "Deployment deployment-88 to production: in_progress (commit 3f9c2a7)", false, -460),
  item("evt_deploy_88_success", "deployment.status", "Deployment deployment-88 to production: success (commit 3f9c2a7)", false, -265),
  item("evt_alert_checkout_5xx", "alert.triggered", "Alert on checkout-api (critical): Checkout 5xx rate above 5%", true, 0),
];
const exactIds = ["evt_deploy_88_in_progress", "evt_deploy_88_success", "evt_pr_412_merged", "evt_check_9002_integration"];

describe("MockInvestigator", () => {
  const investigator = new MockInvestigator();

  it("separates observations, correlations and a hypothesis, citing only pack IDs", async () => {
    const report = await investigator.investigate(
      pack(outage, [correlation("exact_commit", exactIds), correlation("time_only", ["evt_deploy_88_in_progress", "evt_alert_checkout_5xx"])]),
    );
    expect(report.findings.map((f) => [f.id, f.type])).toEqual([
      ["f1", "observation"],
      ["f2", "observation"],
      ["f3", "correlation"],
      ["f4", "correlation"],
      ["f5", "hypothesis"],
    ]);
    expect(report.findings[0]!.statement).toBe(
      "Check payment-gateway-integration completed: failure (commit 3f9c2a7), 12 minutes before the incident start.",
    );
    expect(report.findings[1]!.statement).toMatch(/^Alert on checkout-api .*, at the incident start\.$/);
    expect(report.findings[2]!.statement).toBe("Exact commit match (exact_sha v1): explanation for deployment-88");
    expect(report.findings[3]!.statement).toMatch(/^Time-only association \(time_window v1\)/);
    expect(report.findings[4]!.statement).toMatch(/deployment-88 \(commit 3f9c2a7\) may be involved: it shares a commit/);
    expect(report.findings[4]!.statement).toMatch(/not a finding of cause/);

    expect(report.suggestedChecks.map((c) => [c.id, c.title, c.evidenceIds])).toEqual([
      ["chk1", "Compare error rates before and after deployment deployment-88", ["evt_deploy_88_in_progress", "evt_deploy_88_success"]],
      ["chk2", "Review the failed check on commit 3f9c2a7", ["evt_check_9002_integration"]],
      ["chk3", "Read the diff of PR #412", ["evt_pr_412_merged"]],
    ]);

    const packIds = new Set(outage.map((i) => i.id));
    for (const cited of [...report.findings, ...report.suggestedChecks]) {
      expect(cited.evidenceIds.length).toBeGreaterThan(0);
      for (const id of cited.evidenceIds) expect(packIds.has(id)).toBe(true);
    }
    expect(report.summary).toBe(
      "Reviewed 5 events (2 more in the window not reviewed), 2 adverse events, 1 exact commit match, 1 time-only association.",
    );
    expect(report.caveats).toEqual([...REPORT_CAVEATS]);
  });

  it("is deterministic", async () => {
    const p = pack(outage, [correlation("exact_commit", exactIds)]);
    expect(await investigator.investigate(p)).toEqual(await investigator.investigate(structuredClone(p)));
  });

  it("calls a time-only lead what it is", async () => {
    const report = await investigator.investigate(pack(outage, [correlation("time_only", ["evt_deploy_88_success"])]));
    const hypothesis = report.findings.find((f) => f.type === "hypothesis")!;
    expect(hypothesis.statement).toMatch(/only happened shortly before the incident/);
    expect(report.suggestedChecks).toHaveLength(1);
  });

  it("prefers an exact match with adverse evidence as the lead", async () => {
    const quiet = correlation("exact_commit", ["evt_pr_412_merged"], "deployment-7");
    const loud = correlation("exact_commit", exactIds, "deployment-88");
    const report = await investigator.investigate(pack(outage, [quiet, loud]));
    expect(report.findings.find((f) => f.type === "hypothesis")!.statement).toMatch(/^Deployment deployment-88/);
  });

  it("caps adverse observations and groups the rest", async () => {
    const many = Array.from({ length: 8 }, (_, i) => item(`evt_a${i}`, "alert.triggered", `Alert ${i}`, true, i * 60));
    const report = await investigator.investigate(pack(many, []));
    const observations = report.findings.filter((f) => f.type === "observation");
    expect(observations).toHaveLength(MAX_ADVERSE_OBSERVATIONS + 1);
    expect(observations.at(-1)!.evidenceIds).toEqual(["evt_a5", "evt_a6", "evt_a7"]);
    expect(report.findings.some((f) => f.type === "hypothesis")).toBe(false);
    expect(report.suggestedChecks).toEqual([]);
    expect(report.summary).toMatch(/No correlation suggests a deployment to check\.$/);
  });

  it("reports an empty pack plainly", async () => {
    const report = await investigator.investigate(pack([], []));
    expect(report).toMatchObject({ summary: "No events in the evidence window; nothing to investigate yet.", findings: [], suggestedChecks: [] });
  });
});
