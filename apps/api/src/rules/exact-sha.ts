import { compareEvents, type NormalizedEvent } from "@signaltrail/contracts";
import type { EventRecord } from "../store/types.js";

/**
 * Exact-SHA rule: a deployment in the incident's evidence window is linked to
 * the merged pull requests, check runs and other deployments of the same
 * repository that carry exactly the same commit SHA.
 *
 * A match says "this deployment shipped this change", nothing more. It is
 * stronger than a time-only association (the two facts share a commit, not
 * just a moment), but it is still not evidence that the change caused the
 * incident. Every correlation lists the event IDs it was derived from, so a
 * reader can check each one on the timeline.
 */
export const EXACT_SHA_RULE = {
  id: "exact_sha",
  version: 1,
  description:
    "Links each deployment in the evidence window to merged pull requests, check runs and other deployments in the same repository with exactly the same commit SHA.",
} as const;

export const CORRELATION_CAVEAT =
  "A correlation shows that facts are related, not that a change caused the incident. Check the cited events before drawing conclusions.";

type DeploymentEvent = Extract<NormalizedEvent, { kind: "deployment.status" }>;

export type MatchRelation = "merged_pull_request" | "check_run" | "other_deployment";

export interface ExactShaMatch {
  eventId: string;
  kind: NormalizedEvent["kind"];
  relation: MatchRelation;
  occurredAt: string;
  /** Failed or errored check run, or failed/errored deployment status. */
  adverse: boolean;
  /** Short name: "PR #412", the check name, or the other deployment's ID. */
  label: string;
  summary: string;
}

export interface ExactShaCorrelation {
  rule: typeof EXACT_SHA_RULE.id;
  ruleVersion: typeof EXACT_SHA_RULE.version;
  strength: "exact_commit";
  repositoryId: string;
  commitSha: string;
  deployment: {
    deploymentId: string;
    environment: string;
    /** State of the last status inside the window, in timeline order. */
    latestState: DeploymentEvent["data"]["state"];
    firstStatusAt: string;
    lastStatusAt: string;
    /** This deployment's status events inside the window, in timeline order. */
    statusEventIds: string[];
    adverse: boolean;
  };
  /** Same-commit events inside the window, in timeline order. */
  matches: ExactShaMatch[];
  /** Same-commit events of the repository that lie outside the window (not cited). */
  sameCommitOutsideWindow: number;
  /** True when the same-commit lookup hit its limit, so `matches` may be incomplete. */
  matchesTruncated: boolean;
  /** Every event this correlation was derived from: status events, then matches, in timeline order. */
  evidenceIds: string[];
  explanation: string;
}

export interface EvidenceWindow {
  from: Date;
  to: Date | null;
}

/** Same-commit events of one repository, as read from the store. */
export interface SameCommitEvents {
  events: EventRecord[];
  truncated: boolean;
}

export const commitKey = (repositoryId: string, commitSha: string) => `${repositoryId}@${commitSha}`;

const ADVERSE_CHECK = new Set(["failure", "timed_out"]);
const ADVERSE_DEPLOY = new Set(["failure", "error"]);

export const byTimeline = (a: EventRecord, b: EventRecord) => compareEvents(a.event, b.event);

export function insideWindow(event: NormalizedEvent, window: EvidenceWindow): boolean {
  const at = Date.parse(event.occurredAt);
  return at >= window.from.getTime() && (window.to === null || at <= window.to.getTime());
}

/** Distinct (repository, commit) pairs the rule must look up, in a stable order. */
export function deploymentCommits(statuses: readonly EventRecord[]): { repositoryId: string; commitSha: string }[] {
  const seen = new Map<string, { repositoryId: string; commitSha: string }>();
  for (const r of statuses) {
    if (r.event.kind !== "deployment.status") continue;
    const key = commitKey(r.repositoryId, r.event.commitSha);
    if (!seen.has(key)) seen.set(key, { repositoryId: r.repositoryId, commitSha: r.event.commitSha });
  }
  return [...seen.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).map(([, v]) => v);
}

export function shortSha(sha: string) {
  return sha.slice(0, 7);
}

function describeMatch(event: NormalizedEvent): Omit<ExactShaMatch, "eventId" | "kind" | "occurredAt"> | null {
  switch (event.kind) {
    case "pull_request.merged":
      return {
        relation: "merged_pull_request",
        adverse: false,
        label: `PR #${event.data.number}`,
        summary: `PR #${event.data.number} "${event.data.title}" merged into ${event.data.baseBranch}`,
      };
    case "check_run.completed":
      return {
        relation: "check_run",
        adverse: ADVERSE_CHECK.has(event.data.conclusion),
        label: event.data.name,
        summary: `check ${event.data.name} completed: ${event.data.conclusion}`,
      };
    case "deployment.status":
      return {
        relation: "other_deployment",
        adverse: ADVERSE_DEPLOY.has(event.data.state),
        label: event.data.deploymentId,
        summary: `deployment ${event.data.deploymentId} to ${event.data.environment}: ${event.data.state}`,
      };
    default:
      return null;
  }
}

export function plural(n: number, word: string) {
  return `${n} ${word}${n === 1 ? "" : "s"}`;
}

function explain(c: Omit<ExactShaCorrelation, "explanation">): string {
  const head = `Deployment ${c.deployment.deploymentId} to ${c.deployment.environment} (latest state: ${c.deployment.latestState}) ran commit ${shortSha(c.commitSha)}`;
  const prs = c.matches.filter((m) => m.relation === "merged_pull_request");
  const checks = c.matches.filter((m) => m.relation === "check_run");
  const failedChecks = checks.filter((m) => m.adverse).length;
  const deploys = new Set(c.matches.filter((m) => m.relation === "other_deployment").map((m) => m.label)).size;

  const parts: string[] = [];
  if (prs.length > 0) parts.push(prs.map((m) => m.label).join(", "));
  if (checks.length > 0) {
    parts.push(`${plural(checks.length, "check run")}${failedChecks > 0 ? ` (${failedChecks} failed)` : ""}`);
  }
  if (deploys > 0) parts.push(plural(deploys, "other deployment"));

  let text =
    parts.length > 0
      ? `${head}, the same commit as ${parts.join(" and ")} in the evidence window.`
      : `${head}; no other event in the evidence window has this commit.`;
  if (c.sameCommitOutsideWindow > 0) {
    const n = c.sameCommitOutsideWindow;
    text += ` ${plural(n, "more same-commit event")} ${n === 1 ? "is" : "are"} outside the window and not cited; widen the lookback to include ${n === 1 ? "it" : "them"}.`;
  }
  if (c.matchesTruncated) text += " Not every same-commit event was read; the list may be incomplete.";
  return text;
}

/** One deployment (repository + deployment ID + commit) with its status events inside the window. */
export interface DeploymentGroup {
  repositoryId: string;
  /** Status events inside the window, in timeline order (never empty). */
  statuses: EventRecord[];
  first: DeploymentEvent;
  last: DeploymentEvent;
}

/** Groups in-window deployment statuses per deployment, in timeline order of each deployment's first status. */
export function groupDeployments(statuses: readonly EventRecord[], window: EvidenceWindow): DeploymentGroup[] {
  const groups = new Map<string, { repositoryId: string; statuses: EventRecord[] }>();
  for (const r of [...statuses].sort(byTimeline)) {
    if (r.event.kind !== "deployment.status" || !insideWindow(r.event, window)) continue;
    const key = JSON.stringify([r.repositoryId, r.event.data.deploymentId, r.event.commitSha]);
    const group = groups.get(key) ?? { repositoryId: r.repositoryId, statuses: [] };
    group.statuses.push(r);
    groups.set(key, group);
  }
  return [...groups.values()].map((g) => ({
    ...g,
    first: g.statuses[0]!.event as DeploymentEvent,
    last: g.statuses.at(-1)!.event as DeploymentEvent,
  }));
}

/** The `deployment` block shared by every rule that reports on a deployment. */
export function deploymentFacts(statuses: readonly EventRecord[]): ExactShaCorrelation["deployment"] {
  const first = statuses[0]!.event as DeploymentEvent;
  const last = statuses.at(-1)!.event as DeploymentEvent;
  return {
    deploymentId: first.data.deploymentId,
    environment: last.data.environment,
    latestState: last.data.state,
    firstStatusAt: new Date(first.occurredAt).toISOString(),
    lastStatusAt: new Date(last.occurredAt).toISOString(),
    statusEventIds: statuses.map((s) => s.event.id),
    adverse: statuses.some((s) => s.event.kind === "deployment.status" && ADVERSE_DEPLOY.has(s.event.data.state)),
  };
}

/**
 * Builds one correlation per deployment (repository + deployment ID + commit)
 * that has a status inside the window. `sameCommit` holds, per `commitKey`,
 * the repository's events with that commit; only those inside the window are
 * cited. Pure: the same input always gives the same output in the same order.
 */
export function correlateByExactSha(input: {
  deploymentStatuses: readonly EventRecord[];
  sameCommit: ReadonlyMap<string, SameCommitEvents>;
  window: EvidenceWindow;
}): ExactShaCorrelation[] {
  const correlations: ExactShaCorrelation[] = [];
  for (const { repositoryId, statuses, first } of groupDeployments(input.deploymentStatuses, input.window)) {
    const own = new Set(statuses.map((s) => s.event.id));
    const lookup = input.sameCommit.get(commitKey(repositoryId, first.commitSha)) ?? { events: [], truncated: false };

    const matches: ExactShaMatch[] = [];
    let outside = 0;
    for (const r of [...lookup.events].sort(byTimeline)) {
      const e = r.event;
      if (r.repositoryId !== repositoryId || e.commitSha !== first.commitSha || own.has(e.id)) continue;
      // Other statuses of this same deployment outside the window are not "other deployments".
      if (e.kind === "deployment.status" && e.data.deploymentId === first.data.deploymentId) {
        if (!insideWindow(e, input.window)) outside += 1;
        continue;
      }
      const described = describeMatch(e);
      if (described === null) continue;
      if (!insideWindow(e, input.window)) {
        outside += 1;
        continue;
      }
      matches.push({ eventId: e.id, kind: e.kind, occurredAt: new Date(e.occurredAt).toISOString(), ...described });
    }

    const correlation: Omit<ExactShaCorrelation, "explanation"> = {
      rule: EXACT_SHA_RULE.id,
      ruleVersion: EXACT_SHA_RULE.version,
      strength: "exact_commit",
      repositoryId,
      commitSha: first.commitSha,
      deployment: deploymentFacts(statuses),
      matches,
      sameCommitOutsideWindow: outside,
      matchesTruncated: lookup.truncated,
      evidenceIds: [...statuses.map((s) => s.event.id), ...matches.map((m) => m.eventId)],
    };
    correlations.push({ ...correlation, explanation: explain(correlation) });
  }
  return correlations;
}
