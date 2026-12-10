import {
  commitKey,
  correlateByExactSha,
  deploymentCommits,
  type ExactShaCorrelation,
  type SameCommitEvents,
} from "../rules/exact-sha.js";
import { correlateByTimeWindow, type TimeWindowCorrelation } from "../rules/time-window.js";
import type { IncidentRecord, Store } from "../store/types.js";
import { evidenceWindow } from "./lifecycle.js";

/** Deployment statuses read from one evidence window; more are reported as `truncated`. */
export const MAX_CORRELATED_DEPLOYMENT_STATUSES = 500;
/** Same-commit events read per (repository, commit); more are reported per correlation. */
export const MAX_SAME_COMMIT_EVENTS = 200;
/** Alerts the time-window rule reads per request. */
export const MAX_CORRELATED_ALERTS = 500;

export interface IncidentCorrelations {
  /** Exact-commit matches first, then time-only associations: strongest first. */
  correlations: (ExactShaCorrelation | TimeWindowCorrelation)[];
  truncated: boolean;
}

/**
 * Runs every correlation rule over the incident's stored evidence. Recomputed
 * on each call: the window and the events may have changed since the last one.
 */
export async function correlateIncident(store: Store, incident: IncidentRecord): Promise<IncidentCorrelations> {
  const { workspaceId } = incident;
  const window = evidenceWindow(incident);
  const inWindow = { occurredFrom: window.from, ...(window.to === null ? {} : { occurredTo: window.to }) };

  const statuses = await store.listEvents(workspaceId, {
    repositoryIds: incident.repositoryIds,
    kind: "deployment.status",
    ...inWindow,
    limit: MAX_CORRELATED_DEPLOYMENT_STATUSES + 1,
  });
  const deploymentStatuses = statuses.slice(0, MAX_CORRELATED_DEPLOYMENT_STATUSES);

  const sameCommit = new Map<string, SameCommitEvents>();
  for (const { repositoryId, commitSha } of deploymentCommits(deploymentStatuses)) {
    const events = await store.listEvents(workspaceId, {
      repositoryIds: [repositoryId],
      commitSha,
      limit: MAX_SAME_COMMIT_EVENTS + 1,
    });
    sameCommit.set(commitKey(repositoryId, commitSha), {
      events: events.slice(0, MAX_SAME_COMMIT_EVENTS),
      truncated: events.length > MAX_SAME_COMMIT_EVENTS,
    });
  }

  const alertRows = await store.listEvents(workspaceId, {
    repositoryIds: incident.repositoryIds,
    kind: "alert.triggered",
    ...inWindow,
    limit: MAX_CORRELATED_ALERTS + 1,
  });
  const alerts = alertRows.slice(0, MAX_CORRELATED_ALERTS);

  return {
    correlations: [
      ...correlateByExactSha({ deploymentStatuses, sameCommit, window }),
      ...correlateByTimeWindow({ deploymentStatuses, alerts, window, startedAt: incident.startedAt }),
    ],
    truncated: statuses.length > MAX_CORRELATED_DEPLOYMENT_STATUSES || alertRows.length > MAX_CORRELATED_ALERTS,
  };
}
