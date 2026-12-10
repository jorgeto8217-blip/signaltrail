import { describe, expect, it } from "vitest";
import { MAX_REPORTED_ISSUES, REPORT_LIMITS, validateReport } from "./citations.js";
import type { EvidenceItem, EvidencePack, PackCorrelation } from "./evidence.js";
import { MockInvestigator, REPORT_CAVEATS, type InvestigationReport } from "./mock.js";

const sha = "3f9c2a7".padEnd(40, "0");

function item(id: string, kind: EvidenceItem["kind"], adverse: boolean, secondsFromStart: number): EvidenceItem {
  return {
    id,
    kind,
    repositoryId: "repo_checkout",
    occurredAt: new Date(Date.UTC(2026, 2, 10, 14, 23, 10) + secondsFromStart * 1000).toISOString(),
    commitSha: kind === "alert.triggered" ? null : sha,
    secondsFromStart,
    adverse,
    summary: `${kind} ${id}`,
    reasons: ["near_start"],
  };
}

function correlation(strength: PackCorrelation["strength"], evidenceIds: string[]): PackCorrelation {
  return {
    rule: strength === "exact_commit" ? "exact_sha" : "time_window",
    ruleVersion: 1,
    strength,
    repositoryId: "repo_checkout",
    commitSha: sha,
    deploymentId: "deployment-88",
    explanation: "explanation",
    evidenceIds,
    evidenceOmitted: 0,
  };
}

const items = [
  item("evt_pr_412_merged", "pull_request.merged", false, -1259),
  item("evt_check_9002_integration", "check_run.completed", true, -703),
  item("evt_deploy_88_success", "deployment.status", false, -265),
  item("evt_alert_checkout_5xx", "alert.triggered", true, 0),
];
const exact = correlation("exact_commit", ["evt_pr_412_merged", "evt_check_9002_integration", "evt_deploy_88_success"]);
const timeOnly = correlation("time_only", ["evt_deploy_88_success", "evt_alert_checkout_5xx"]);

const pack: EvidencePack = {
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
  correlations: [exact, timeOnly],
  omitted: { events: 0, byKind: {}, correlations: 0, candidatesTruncated: false },
};

function report(overrides: Partial<InvestigationReport> = {}): InvestigationReport {
  return {
    summary: "Reviewed 4 events.",
    findings: [
      { id: "f1", type: "observation", statement: "The checkout alert fired.", evidenceIds: ["evt_alert_checkout_5xx"] },
      { id: "f2", type: "correlation", statement: "Exact commit match.", evidenceIds: exact.evidenceIds },
      { id: "f3", type: "hypothesis", statement: "deployment-88 may be involved.", evidenceIds: ["evt_deploy_88_success"] },
    ],
    suggestedChecks: [
      { id: "chk1", title: "Compare error rates", rationale: "Before and after.", evidenceIds: ["evt_deploy_88_success"] },
    ],
    caveats: [...REPORT_CAVEATS],
    ...overrides,
  };
}

const codes = (raw: unknown) => {
  const result = validateReport(raw, pack);
  return result.ok ? [] : result.issues.map((i) => [i.code, i.path, i.evidenceId]);
};

describe("validateReport", () => {
  it("accepts a report that cites only pack events", () => {
    const result = validateReport(report(), pack);
    expect(result).toEqual({ ok: true, report: report() });
  });

  it("accepts every report the mock investigator writes", async () => {
    const mock = new MockInvestigator();
    for (const p of [pack, { ...pack, correlations: [] }, { ...pack, items: [], correlations: [] }]) {
      expect(validateReport(await mock.investigate(p), p).ok).toBe(true);
    }
  });

  it("rejects an unknown evidence ID wherever it is cited", () => {
    const bad = report();
    bad.findings[0]!.evidenceIds = ["evt_alert_checkout_5xx", "evt_made_up"];
    bad.suggestedChecks[0]!.evidenceIds = ["evt_other_workspace"];
    expect(codes(bad)).toEqual([
      ["unknown_evidence_id", "findings.0.evidenceIds.1", "evt_made_up"],
      ["unknown_evidence_id", "suggestedChecks.0.evidenceIds.0", "evt_other_workspace"],
    ]);
  });

  it("rejects an event of the incident's window that was left out of the pack", () => {
    // Known to the workspace and even to the incident, but the investigator never saw it.
    const bad = report();
    bad.findings[2]!.evidenceIds = ["evt_deploy_88_in_progress"];
    expect(codes(bad)).toEqual([["unknown_evidence_id", "findings.2.evidenceIds.0", "evt_deploy_88_in_progress"]]);
  });

  it("requires a citation on every finding and check, each cited once", () => {
    const bad = report();
    bad.findings[0]!.evidenceIds = [];
    bad.suggestedChecks[0]!.evidenceIds = ["evt_deploy_88_success", "evt_deploy_88_success"];
    expect(codes(bad)).toEqual([
      ["missing_citation", "findings.0.evidenceIds", undefined],
      ["duplicate_citation", "suggestedChecks.0.evidenceIds.1", "evt_deploy_88_success"],
    ]);
  });

  it("refuses duplicate entry IDs within a list", () => {
    const bad = report();
    bad.findings[1]!.id = "f1";
    bad.suggestedChecks.push({ ...bad.suggestedChecks[0]! });
    expect(codes(bad)).toEqual([
      ["duplicate_entry_id", "findings.1.id", undefined],
      ["duplicate_entry_id", "suggestedChecks.1.id", undefined],
    ]);
  });

  it("requires a correlation finding to cite events of one pack correlation", () => {
    const mixed = report();
    // Each ID is in the pack, but no single correlation holds both.
    mixed.findings[1]!.evidenceIds = ["evt_pr_412_merged", "evt_alert_checkout_5xx"];
    expect(codes(mixed)).toEqual([["correlation_not_in_pack", "findings.1.evidenceIds", undefined]]);

    const subset = report();
    subset.findings[1]!.evidenceIds = ["evt_alert_checkout_5xx"];
    expect(validateReport(subset, pack).ok).toBe(true);

    expect(validateReport(report(), { ...pack, correlations: [] })).toMatchObject({
      ok: false,
      issues: [{ code: "correlation_not_in_pack" }],
    });
  });

  it("refuses malformed reports and extra fields instead of dropping them", () => {
    expect(codes(null)).toEqual([["invalid_shape", "", undefined]]);
    expect(codes({ ...report(), verdict: "root cause found" })).toEqual([["invalid_shape", "", undefined]]);
    const extraOnFinding = report();
    Object.assign(extraOnFinding.findings[0]!, { confidence: 0.99 });
    expect(codes(extraOnFinding)).toEqual([["invalid_shape", "findings.0", undefined]]);
    expect(codes(report({ caveats: [] }))).toEqual([["invalid_shape", "caveats", undefined]]);
    expect(codes(report({ summary: "   " }))).toEqual([["invalid_shape", "summary", undefined]]);
    const conclusion = report();
    (conclusion.findings[2] as { type: string }).type = "root_cause";
    expect(codes(conclusion)).toEqual([["invalid_shape", "findings.2.type", undefined]]);
    const badId = report();
    badId.findings[0]!.id = "f 1";
    expect(codes(badId)).toEqual([["invalid_shape", "findings.0.id", undefined]]);
  });

  it("enforces the size limits", () => {
    expect(codes(report({ summary: "x".repeat(REPORT_LIMITS.summaryChars + 1) }))[0]?.[0]).toBe("invalid_shape");
    const many = report();
    many.findings = Array.from({ length: REPORT_LIMITS.findings + 1 }, (_, i) => ({
      id: `f${i}`,
      type: "observation" as const,
      statement: "x",
      evidenceIds: ["evt_alert_checkout_5xx"],
    }));
    expect(codes(many)).toEqual([["invalid_shape", "findings", undefined]]);
    const long = report();
    long.findings[0]!.evidenceIds = Array.from({ length: REPORT_LIMITS.citationsPerEntry + 1 }, (_, i) => `evt_${i}`);
    expect(codes(long)).toEqual([["invalid_shape", "findings.0.evidenceIds", undefined]]);
  });

  it("caps the issue list and counts the rest", () => {
    const bad = report();
    bad.findings = Array.from({ length: REPORT_LIMITS.findings }, (_, i) => ({
      id: `f${i}`,
      type: "observation" as const,
      statement: "x",
      evidenceIds: [`evt_fake_${i}`],
    }));
    const result = validateReport(bad, pack);
    expect(result).toMatchObject({ ok: false, issuesOmitted: REPORT_LIMITS.findings - MAX_REPORTED_ISSUES });
    expect(result.ok ? 0 : result.issues.length).toBe(MAX_REPORTED_ISSUES);
  });

  it("returns the same answer for the same input", () => {
    const bad = report();
    bad.findings[0]!.evidenceIds = ["evt_x"];
    expect(validateReport(structuredClone(bad), pack)).toEqual(validateReport(bad, pack));
  });
});
