import { describe, expect, it } from "vitest";
import type { Correlation } from "./api";
import { STRENGTH_LABELS, citedEventIds, ruleLabel, splitByStrength } from "./correlations";

const deployment = {
  deploymentId: "deployment-88",
  environment: "production",
  latestState: "success",
  firstStatusAt: "2026-03-10T14:15:30.000Z",
  lastStatusAt: "2026-03-10T14:18:45.000Z",
  statusEventIds: ["evt_a"],
  adverse: false,
};
const exact: Correlation = {
  rule: "exact_sha",
  ruleVersion: 1,
  strength: "exact_commit",
  repositoryId: "repo_checkout",
  commitSha: "a".repeat(40),
  deployment,
  matches: [],
  sameCommitOutsideWindow: 0,
  matchesTruncated: false,
  evidenceIds: ["evt_a", "evt_b"],
  explanation: "…",
};
const timeOnly: Correlation = {
  rule: "time_window",
  ruleVersion: 1,
  strength: "time_only",
  repositoryId: "repo_checkout",
  commitSha: "a".repeat(40),
  deployment,
  parameters: { proximityMinutes: 60 },
  secondsBeforeStart: 460,
  followingAlerts: [],
  alertsTruncated: 0,
  evidenceIds: ["evt_a", "evt_a", "evt_c"],
  explanation: "…",
};

describe("correlations", () => {
  it("keeps exact-commit matches and time-only associations apart", () => {
    const { exact: e, timeOnly: t } = splitByStrength([timeOnly, exact, timeOnly]);
    expect(e).toEqual([exact]);
    expect(t).toEqual([timeOnly, timeOnly]);
    expect(splitByStrength([])).toEqual({ exact: [], timeOnly: [] });
  });

  it("labels the two strengths differently and never as cause", () => {
    expect(STRENGTH_LABELS.exact_commit.badge).not.toBe(STRENGTH_LABELS.time_only.badge);
    expect(STRENGTH_LABELS.time_only.note).toMatch(/leads, not findings/);
    for (const label of Object.values(STRENGTH_LABELS)) expect(JSON.stringify(label)).not.toMatch(/caus/i);
  });

  it("names the rule version and lists cited events once", () => {
    expect(ruleLabel(exact)).toBe("exact_sha v1");
    expect(citedEventIds(timeOnly)).toEqual(["evt_a", "evt_c"]);
  });
});
