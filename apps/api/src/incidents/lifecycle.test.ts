import { describe, expect, it } from "vitest";
import {
  INCIDENT_STATUSES,
  allowedStatuses,
  applyIncidentChanges,
  evidenceWindow,
  type IncidentState,
  type IncidentStatus,
} from "./lifecycle.js";

const start = new Date("2026-03-10T14:23:10.000Z");
const later = new Date("2026-03-10T15:00:00.000Z");
const muchLater = new Date("2026-03-10T16:30:00.000Z");

function state(overrides: Partial<IncidentState> = {}): IncidentState {
  return {
    title: "Checkout errors",
    summary: null,
    severity: "sev2",
    status: "open",
    lookbackMinutes: 60,
    repositoryIds: ["repo_a", "repo_b"],
    startedAt: start,
    mitigatedAt: null,
    resolvedAt: null,
    ...overrides,
  };
}

const at: Record<IncidentStatus, Partial<IncidentState>> = {
  open: {},
  mitigated: { status: "mitigated", mitigatedAt: later },
  resolved: { status: "resolved", mitigatedAt: later, resolvedAt: later },
};

describe("incident lifecycle", () => {
  const allowed: [IncidentStatus, IncidentStatus][] = [
    ["open", "mitigated"],
    ["open", "resolved"],
    ["mitigated", "open"],
    ["mitigated", "resolved"],
    ["resolved", "open"],
  ];

  it("allows exactly the documented moves", () => {
    for (const from of INCIDENT_STATUSES) {
      for (const to of INCIDENT_STATUSES) {
        if (from === to) continue;
        const result = applyIncidentChanges(state(at[from]), { status: to }, muchLater);
        const expected = allowed.some(([f, t]) => f === from && t === to);
        expect(result.outcome, `${from} → ${to}`).toBe(expected ? "updated" : "invalid_transition");
        expect(allowedStatuses(from).includes(to)).toBe(expected);
      }
    }
  });

  it("keeps the timestamps in step with the status", () => {
    const mitigated = applyIncidentChanges(state(), { status: "mitigated" }, later);
    expect(mitigated).toMatchObject({ state: { status: "mitigated", mitigatedAt: later, resolvedAt: null } });

    // Resolving keeps the original mitigation time.
    const resolved = applyIncidentChanges(state(at.mitigated), { status: "resolved" }, muchLater);
    expect(resolved).toMatchObject({ state: { mitigatedAt: later, resolvedAt: muchLater } });

    // Resolving an open incident marks impact as stopped at the same moment.
    const direct = applyIncidentChanges(state(), { status: "resolved" }, muchLater);
    expect(direct).toMatchObject({ state: { mitigatedAt: muchLater, resolvedAt: muchLater } });

    const reopened = applyIncidentChanges(state(at.resolved), { status: "open" }, muchLater);
    expect(reopened).toMatchObject({ state: { status: "open", mitigatedAt: null, resolvedAt: null } });

    const regressed = applyIncidentChanges(state(at.mitigated), { status: "open" }, muchLater);
    expect(regressed).toMatchObject({ state: { status: "open", mitigatedAt: null } });
  });

  it("never dates a status change before the start, even with clock skew", () => {
    const skewed = new Date(start.getTime() - 30_000);
    const result = applyIncidentChanges(state(), { status: "resolved" }, skewed);
    expect(result).toMatchObject({ state: { mitigatedAt: start, resolvedAt: start } });
  });

  it("reports unchanged when every given field already has that value", () => {
    const current = state({ summary: "s" });
    const same = { title: current.title, summary: "s", severity: current.severity, status: current.status };
    expect(applyIncidentChanges(current, same, later)).toEqual({ outcome: "unchanged" });
    expect(applyIncidentChanges(current, { repositoryIds: ["repo_b", "repo_a", "repo_a"] }, later)).toEqual({
      outcome: "unchanged",
    });
  });

  it("sorts and deduplicates repository IDs and does not touch the input", () => {
    const current = state();
    const result = applyIncidentChanges(current, { repositoryIds: ["repo_c", "repo_a", "repo_c"] }, later);
    expect(result).toMatchObject({ outcome: "updated", state: { repositoryIds: ["repo_a", "repo_c"] } });
    expect(current.repositoryIds).toEqual(["repo_a", "repo_b"]);
  });

  it("derives the evidence window from the start, the lookback and the resolution", () => {
    expect(evidenceWindow(state())).toEqual({ from: new Date("2026-03-10T13:23:10.000Z"), to: null });
    expect(evidenceWindow(state({ ...at.resolved, lookbackMinutes: 0 }))).toEqual({ from: start, to: later });
  });
});
