/**
 * Incident lifecycle rules, shared by both stores so they cannot drift.
 *
 * - open:      under investigation
 * - mitigated: impact stopped, cause not settled yet
 * - resolved:  closed; can be reopened if the problem comes back
 *
 * Allowed moves: open → mitigated | resolved, mitigated → open | resolved,
 * resolved → open. Timestamps follow the status: `mitigatedAt` is set when
 * impact stops (resolving an open incident sets it too) and cleared when the
 * incident goes back to open; `resolvedAt` is set only while resolved.
 */
export const INCIDENT_STATUSES = ["open", "mitigated", "resolved"] as const;
export type IncidentStatus = (typeof INCIDENT_STATUSES)[number];

/** sev1 is the most severe. */
export const INCIDENT_SEVERITIES = ["sev1", "sev2", "sev3", "sev4"] as const;
export type IncidentSeverity = (typeof INCIDENT_SEVERITIES)[number];

export const MAX_INCIDENT_REPOSITORIES = 20;
export const DEFAULT_LOOKBACK_MINUTES = 240;
export const MAX_LOOKBACK_MINUTES = 7 * 24 * 60;

const TRANSITIONS: Record<IncidentStatus, readonly IncidentStatus[]> = {
  open: ["mitigated", "resolved"],
  mitigated: ["open", "resolved"],
  resolved: ["open"],
};

export function allowedStatuses(from: IncidentStatus): readonly IncidentStatus[] {
  return TRANSITIONS[from];
}

/** The fields of an incident a maintainer may change after creating it. */
export interface IncidentFields {
  title: string;
  summary: string | null;
  severity: IncidentSeverity;
  status: IncidentStatus;
  lookbackMinutes: number;
  /** Sorted, without duplicates. */
  repositoryIds: string[];
}

export interface IncidentState extends IncidentFields {
  startedAt: Date;
  mitigatedAt: Date | null;
  resolvedAt: Date | null;
}

export type IncidentChanges = Partial<IncidentFields>;

export type ApplyChangesResult =
  | { outcome: "updated"; state: IncidentState }
  | { outcome: "unchanged" }
  | { outcome: "invalid_transition"; from: IncidentStatus; to: IncidentStatus };

export function normalizeRepositoryIds(ids: readonly string[]): string[] {
  return [...new Set(ids)].sort();
}

/**
 * Applies a change set to an incident at time `now`. Returns "unchanged" when
 * every given field already has that value, so a retried request does not
 * bump the version twice.
 */
export function applyIncidentChanges(current: IncidentState, changes: IncidentChanges, now: Date): ApplyChangesResult {
  const next: IncidentState = { ...current, repositoryIds: [...current.repositoryIds] };
  let changed = false;

  if (changes.title !== undefined && changes.title !== current.title) {
    next.title = changes.title;
    changed = true;
  }
  if (changes.summary !== undefined && changes.summary !== current.summary) {
    next.summary = changes.summary;
    changed = true;
  }
  if (changes.severity !== undefined && changes.severity !== current.severity) {
    next.severity = changes.severity;
    changed = true;
  }
  if (changes.lookbackMinutes !== undefined && changes.lookbackMinutes !== current.lookbackMinutes) {
    next.lookbackMinutes = changes.lookbackMinutes;
    changed = true;
  }
  if (changes.repositoryIds !== undefined) {
    const ids = normalizeRepositoryIds(changes.repositoryIds);
    if (ids.join(",") !== current.repositoryIds.join(",")) {
      next.repositoryIds = ids;
      changed = true;
    }
  }
  if (changes.status !== undefined && changes.status !== current.status) {
    const to = changes.status;
    if (!TRANSITIONS[current.status].includes(to)) {
      return { outcome: "invalid_transition", from: current.status, to };
    }
    // Times are never earlier than the start, even with a little clock skew.
    const at = now < current.startedAt ? current.startedAt : now;
    next.status = to;
    if (to === "open") {
      next.mitigatedAt = null;
      next.resolvedAt = null;
    } else if (to === "mitigated") {
      next.mitigatedAt = at;
      next.resolvedAt = null;
    } else {
      next.mitigatedAt = current.mitigatedAt ?? at;
      next.resolvedAt = at;
    }
    changed = true;
  }

  return changed ? { outcome: "updated", state: next } : { outcome: "unchanged" };
}

/**
 * Events from the incident's repositories inside this window are its
 * candidate evidence: from `lookbackMinutes` before the start until it was
 * resolved (open-ended while unresolved).
 */
export function evidenceWindow(state: Pick<IncidentState, "startedAt" | "lookbackMinutes" | "resolvedAt">) {
  return {
    from: new Date(state.startedAt.getTime() - state.lookbackMinutes * 60_000),
    to: state.resolvedAt,
  };
}
