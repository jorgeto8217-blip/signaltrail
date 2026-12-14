import { describe, expect, it } from "vitest";
import type { TimelineEvent } from "./api";
import {
  cleanCommitSha,
  cleanSearchText,
  describeEvent,
  formatLookback,
  formatOffset,
  formatUtc,
  hrefWith,
  incidentChangedSince,
  incidentFilterQuery,
  isAdverse,
  looksLikeId,
  readEvidenceParams,
  readIncidentListParams,
  shortSha,
  startDividerIndex,
} from "./evidence";

const SHA = "a".repeat(40);
const common = {
  workspaceId: "ws_demo",
  source: "replay" as const,
  sourceId: "1",
  occurredAt: "2026-11-12T14:00:00.000Z",
  repository: { owner: "acme", name: "checkout" },
  provenance: { deliveryId: "dlv_1", receivedAt: "2026-11-12T14:00:01.000Z", fixture: "checkout-outage" },
  repositoryId: "repo_checkout",
  recordedAt: "2026-11-12T14:00:02.000Z",
};

const check = (conclusion: "success" | "failure" | "timed_out" | "neutral"): TimelineEvent => ({
  ...common,
  id: "evt_check",
  kind: "check_run.completed",
  commitSha: SHA,
  data: { name: "e2e", conclusion },
});

const deploy = (state: "success" | "error" | "in_progress"): TimelineEvent => ({
  ...common,
  id: "evt_deploy",
  kind: "deployment.status",
  commitSha: SHA,
  data: { deploymentId: "d-42", environment: "production", state },
});

const merged: TimelineEvent = {
  ...common,
  id: "evt_pr",
  kind: "pull_request.merged",
  commitSha: SHA,
  data: { number: 128, title: "Retry payment calls", author: "maria", baseBranch: "main" },
};

const alert: TimelineEvent = {
  ...common,
  id: "evt_alert",
  kind: "alert.triggered",
  commitSha: null,
  data: { service: "checkout", summary: "5xx above 5%", severity: "critical" },
};

describe("readIncidentListParams", () => {
  it("keeps known values", () => {
    expect(readIncidentListParams({ status: "open", severity: "sev2", cursor: "abc_-1" })).toEqual({
      status: "open",
      severity: "sev2",
      cursor: "abc_-1",
    });
  });

  it("drops unknown, repeated and malformed values", () => {
    expect(readIncidentListParams({ status: "closed", severity: ["sev1", "sev2"], cursor: "a b" })).toEqual({});
    expect(readIncidentListParams({ status: "", cursor: "x".repeat(513) })).toEqual({});
  });

  it("keeps a search and a commit, cleaned", () => {
    expect(readIncidentListParams({ q: "  checkout  ", commit: ` ${SHA.toUpperCase()} ` })).toEqual({
      q: "checkout",
      commit: SHA,
    });
    expect(readIncidentListParams({ q: ["a", "b"], commit: "abc123" })).toEqual({});
  });
});

describe("cleanSearchText", () => {
  it("trims and drops blank text", () => {
    expect(cleanSearchText("  100% cpu ")).toBe("100% cpu");
    expect(cleanSearchText("   ")).toBeUndefined();
    expect(cleanSearchText(undefined)).toBeUndefined();
  });

  it("drops text the API would refuse", () => {
    expect(cleanSearchText("a".repeat(100))).toBe("a".repeat(100));
    expect(cleanSearchText(`${"a".repeat(100)}  `)).toBe("a".repeat(100));
    expect(cleanSearchText("a".repeat(101))).toBeUndefined();
    expect(cleanSearchText("a\u0000b")).toBeUndefined();
    expect(cleanSearchText("a\nb")).toBeUndefined();
  });
});

describe("cleanCommitSha", () => {
  it("accepts a full SHA in either case", () => {
    expect(cleanCommitSha(SHA.toUpperCase())).toBe(SHA);
    expect(cleanCommitSha(`  ${SHA}\n`)).toBe(SHA);
  });

  it("drops short, long and non-hex values", () => {
    expect(cleanCommitSha(SHA.slice(0, 12))).toBeUndefined();
    expect(cleanCommitSha(`${SHA}0`)).toBeUndefined();
    expect(cleanCommitSha("g".repeat(40))).toBeUndefined();
  });
});

describe("incidentFilterQuery", () => {
  it("keeps the filters and leaves out the cursor", () => {
    const query = incidentFilterQuery({ q: "checkout", commit: SHA, status: "open", cursor: "abc" });
    expect(hrefWith("/x", query)).toBe(`/x?q=checkout&commit=${SHA}&status=open`);
  });
});

describe("readEvidenceParams", () => {
  const covered = ["repo_checkout", "repo_payments"];

  it("keeps a known kind and a covered repository", () => {
    expect(readEvidenceParams({ kind: "deployment.status", repo: "repo_payments" }, covered)).toEqual({
      kind: "deployment.status",
      repositoryId: "repo_payments",
      dividerShown: false,
    });
  });

  it("drops kinds and repositories the incident does not have", () => {
    expect(readEvidenceParams({ kind: "deployment.rolled_back", repo: "repo_other" }, covered)).toEqual({
      dividerShown: false,
    });
    expect(readEvidenceParams({ repo: "../repositories" }, covered)).toEqual({ dividerShown: false });
  });

  it("reads the seen version and divider flag only together with a cursor", () => {
    expect(readEvidenceParams({ cursor: "c1", v: "3", started: "1" }, covered)).toEqual({
      cursor: "c1",
      seenVersion: 3,
      dividerShown: true,
    });
    expect(readEvidenceParams({ started: "1" }, covered).dividerShown).toBe(false);
    expect(readEvidenceParams({ v: "0" }, covered).seenVersion).toBeUndefined();
    expect(readEvidenceParams({ v: "1e3" }, covered).seenVersion).toBeUndefined();
  });
});

describe("looksLikeId", () => {
  it("checks the prefix and shape", () => {
    expect(looksLikeId("inc", "inc_demo_checkout_outage")).toBe(true);
    expect(looksLikeId("inc", "ws_demo")).toBe(false);
    expect(looksLikeId("ws", "ws_Demo")).toBe(false);
    expect(looksLikeId("ws", "ws_demo/../x")).toBe(false);
  });
});

describe("hrefWith", () => {
  it("leaves out empty values and encodes the rest", () => {
    expect(hrefWith("/x", { kind: undefined, repo: "" })).toBe("/x");
    expect(hrefWith("/x", { kind: "check_run.completed", cursor: "a=b", v: 2 })).toBe(
      "/x?kind=check_run.completed&cursor=a%3Db&v=2",
    );
  });
});

describe("formatting", () => {
  it("formats UTC times, with milliseconds only when present", () => {
    expect(formatUtc("2026-11-12T14:03:05.000Z")).toBe("2026-11-12 14:03:05 UTC");
    expect(formatUtc("2026-11-12T14:03:05.250Z")).toBe("2026-11-12 14:03:05.250 UTC");
    expect(formatUtc("not a date")).toBe("not a date");
  });

  it("describes the offset to the incident start", () => {
    const start = "2026-11-12T14:00:00.000Z";
    expect(formatOffset(start, start)).toBe("at start");
    expect(formatOffset("2026-11-12T13:17:30.000Z", start)).toBe("42 min before start");
    expect(formatOffset("2026-11-12T15:05:00.000Z", start)).toBe("1 h 5 min after start");
    expect(formatOffset("2026-11-12T14:00:20.000Z", start)).toBe("20 s after start");
    expect(formatOffset("2026-11-12T14:00:00.400Z", start)).toBe("<1 s after start");
    expect(formatOffset("2026-11-14T14:00:00.000Z", start)).toBe("2 d after start");
  });

  it("formats the lookback", () => {
    expect(formatLookback(0)).toBe("no lookback");
    expect(formatLookback(45)).toBe("45 min");
    expect(formatLookback(240)).toBe("4 h");
    expect(formatLookback(90)).toBe("1 h 30 min");
  });

  it("shortens commit SHAs", () => {
    expect(shortSha(SHA)).toBe("aaaaaaa");
    expect(shortSha(null)).toBeNull();
  });
});

describe("describeEvent and isAdverse", () => {
  it("describes every kind from its own fields", () => {
    expect(describeEvent(merged)).toBe("#128 “Retry payment calls” by maria into main");
    expect(describeEvent(check("timed_out"))).toBe("e2e: timed out");
    expect(describeEvent(deploy("in_progress"))).toBe("production deployment d-42: in progress");
    expect(describeEvent(alert)).toBe("checkout (critical): 5xx above 5%");
  });

  it("marks failures and alerts only", () => {
    expect(isAdverse(check("failure"))).toBe(true);
    expect(isAdverse(check("timed_out"))).toBe(true);
    expect(isAdverse(check("neutral"))).toBe(false);
    expect(isAdverse(deploy("error"))).toBe(true);
    expect(isAdverse(deploy("success"))).toBe(false);
    expect(isAdverse(alert)).toBe(true);
    expect(isAdverse(merged)).toBe(false);
  });
});

describe("startDividerIndex", () => {
  const start = "2026-11-12T14:00:00.000Z";
  const at = (...times: string[]) => times.map((t) => ({ occurredAt: `2026-11-12T${t}:00.000Z` }));

  it("goes before the first event at or after the start", () => {
    expect(startDividerIndex(at("13:00", "13:59", "14:00", "14:05"), start, { alreadyShown: false, last: true })).toBe(2);
    expect(startDividerIndex(at("14:00"), start, { alreadyShown: false, last: true })).toBe(0);
  });

  it("is not repeated once an earlier page showed it", () => {
    expect(startDividerIndex(at("13:00", "14:05"), start, { alreadyShown: true, last: true })).toBeNull();
  });

  it("waits for a later page while every event so far is before the start", () => {
    expect(startDividerIndex(at("13:00", "13:30"), start, { alreadyShown: false, last: false })).toBeNull();
    expect(startDividerIndex(at("13:00", "13:30"), start, { alreadyShown: false, last: true })).toBe(2);
    expect(startDividerIndex([], start, { alreadyShown: false, last: true })).toBe(0);
  });
});

describe("incidentChangedSince", () => {
  it("is true only when an earlier page saw another version", () => {
    expect(incidentChangedSince(undefined, 3)).toBe(false);
    expect(incidentChangedSince(3, 3)).toBe(false);
    expect(incidentChangedSince(2, 3)).toBe(true);
  });
});
