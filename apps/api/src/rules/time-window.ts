import type { NormalizedEvent } from "@signaltrail/contracts";
import type { EventRecord } from "../store/types.js";
import {
  byTimeline,
  deploymentFacts,
  groupDeployments,
  insideWindow,
  plural,
  shortSha,
  type EvidenceWindow,
  type ExactShaCorrelation,
} from "./exact-sha.js";

/**
 * Time-window rule: a deployment whose first status in the evidence window
 * came shortly before the incident started is associated with the incident,
 * together with the alerts that fired soon after that deployment.
 *
 * This is the weakest kind of correlation SignalTrail reports: the facts only
 * happened close together. Nothing links them beyond the clock, so the result
 * is labelled `time_only` and its explanation says so.
 */
export const TIME_WINDOW_RULE = {
  id: "time_window",
  version: 1,
  description:
    "Associates each deployment that started at most the proximity before the incident start with the incident, and cites the alerts that fired within the proximity after that deployment. Time only: no shared commit or other link is implied.",
} as const;

export const DEFAULT_PROXIMITY_MINUTES = 60;
/** Alerts cited per deployment; more are counted in `alertsTruncated`. */
export const MAX_ALERTS_PER_DEPLOYMENT = 20;

type AlertEvent = Extract<NormalizedEvent, { kind: "alert.triggered" }>;

export interface FollowingAlert {
  eventId: string;
  occurredAt: string;
  /** Seconds from the deployment's first status to the alert. */
  secondsAfterDeployment: number;
  sameRepository: boolean;
  severity: AlertEvent["data"]["severity"];
  label: string;
  summary: string;
}

export interface TimeWindowCorrelation {
  rule: typeof TIME_WINDOW_RULE.id;
  ruleVersion: typeof TIME_WINDOW_RULE.version;
  strength: "time_only";
  repositoryId: string;
  commitSha: string;
  deployment: ExactShaCorrelation["deployment"];
  /** Parameters the rule ran with, so the result can be reproduced. */
  parameters: { proximityMinutes: number };
  /** Seconds from the deployment's first in-window status to the incident start (≥ 0). */
  secondsBeforeStart: number;
  /** Alerts inside the window within the proximity after the deployment, in timeline order. */
  followingAlerts: FollowingAlert[];
  /** Number of qualifying alerts left out because of `MAX_ALERTS_PER_DEPLOYMENT`. */
  alertsTruncated: number;
  /** Every event this association was derived from: status events, then alerts, in timeline order. */
  evidenceIds: string[];
  explanation: string;
}

function duration(seconds: number): string {
  if (seconds < 60) return plural(seconds, "second");
  const minutes = Math.floor(seconds / 60);
  const rest = seconds % 60;
  return rest === 0 ? plural(minutes, "minute") : `${plural(minutes, "minute")} ${plural(rest, "second")}`;
}

function explain(c: Omit<TimeWindowCorrelation, "explanation">): string {
  const d = c.deployment;
  let text = `Deployment ${d.deploymentId} to ${d.environment} (commit ${shortSha(c.commitSha)}, latest state: ${d.latestState}) started ${duration(c.secondsBeforeStart)} before the incident`;
  const alerts = c.followingAlerts.length + c.alertsTruncated;
  if (alerts > 0) {
    const other = c.followingAlerts.filter((a) => !a.sameRepository).length;
    text += `; ${plural(alerts, "alert")} fired within ${plural(c.parameters.proximityMinutes, "minute")} after it`;
    if (other > 0) text += ` (${other} from another repository)`;
  }
  text += ". They are only close in time; nothing here links the deployment to the incident.";
  if (c.alertsTruncated > 0) text += ` ${c.alertsTruncated} more not listed.`;
  return text;
}

/**
 * Builds one association per deployment whose first in-window status lies in
 * [start − proximity, start]. Deployments that began after the start (for
 * example a rollback) are left out: they cannot have preceded it. Pure: the
 * same input always gives the same output in the same order.
 */
export function correlateByTimeWindow(input: {
  deploymentStatuses: readonly EventRecord[];
  alerts: readonly EventRecord[];
  window: EvidenceWindow;
  startedAt: Date;
  proximityMinutes?: number;
}): TimeWindowCorrelation[] {
  const proximityMinutes = input.proximityMinutes ?? DEFAULT_PROXIMITY_MINUTES;
  const proximityMs = proximityMinutes * 60_000;
  const start = input.startedAt.getTime();
  const alerts = [...input.alerts]
    .filter((r) => r.event.kind === "alert.triggered" && insideWindow(r.event, input.window))
    .sort(byTimeline);

  const correlations: TimeWindowCorrelation[] = [];
  for (const { repositoryId, statuses, first } of groupDeployments(input.deploymentStatuses, input.window)) {
    const deployedAt = Date.parse(first.occurredAt);
    if (deployedAt > start || start - deployedAt > proximityMs) continue;

    const qualifying = alerts.filter((r) => {
      const at = Date.parse(r.event.occurredAt);
      return at >= deployedAt && at - deployedAt <= proximityMs;
    });
    const cited = qualifying.slice(0, MAX_ALERTS_PER_DEPLOYMENT);
    const followingAlerts = cited.map((r): FollowingAlert => {
      const e = r.event as AlertEvent;
      return {
        eventId: e.id,
        occurredAt: new Date(e.occurredAt).toISOString(),
        secondsAfterDeployment: Math.floor((Date.parse(e.occurredAt) - deployedAt) / 1000),
        sameRepository: r.repositoryId === repositoryId,
        severity: e.data.severity,
        label: `${e.data.service} (${e.data.severity})`,
        summary: e.data.summary,
      };
    });

    const deployment = deploymentFacts(statuses);
    const correlation: Omit<TimeWindowCorrelation, "explanation"> = {
      rule: TIME_WINDOW_RULE.id,
      ruleVersion: TIME_WINDOW_RULE.version,
      strength: "time_only",
      repositoryId,
      commitSha: first.commitSha,
      deployment,
      parameters: { proximityMinutes },
      secondsBeforeStart: Math.floor((start - deployedAt) / 1000),
      followingAlerts,
      alertsTruncated: qualifying.length - cited.length,
      evidenceIds: [...deployment.statusEventIds, ...followingAlerts.map((a) => a.eventId)],
    };
    correlations.push({ ...correlation, explanation: explain(correlation) });
  }
  return correlations;
}
