import { createHash } from "node:crypto";
import { compareEvents, type EventKind, type NormalizedEvent } from "@signaltrail/contracts";
import { shortSha, type ExactShaCorrelation } from "../rules/exact-sha.js";
import type { TimeWindowCorrelation } from "../rules/time-window.js";
import type { EventRecord } from "../store/types.js";

/**
 * Bounded evidence selection: the investigator never sees the whole timeline,
 * only a small, fixed-size pack of events chosen by rules a reader can follow.
 * Every item says why it was chosen, and the pack says how much was left out,
 * so a report built on it can be judged against what it did not see.
 */

/** Events an investigator receives at most. */
export const MAX_EVIDENCE_ITEMS = 40;
/** Window events read as candidates; more are reported as `candidatesTruncated`. */
export const MAX_CANDIDATE_EVENTS = 1000;
/** Correlations passed on to the investigator, strongest first. */
export const MAX_PACK_CORRELATIONS = 10;
/** Characters of source text (titles, alert summaries) kept per item. */
export const MAX_SUMMARY_CHARS = 240;

export const SELECTION_POLICY = { id: "evidence_selection", version: 1 } as const;

/**
 * Why an event was selected, in priority order:
 * - exact_commit_match:    cited by an exact-SHA correlation
 * - adverse:               a failed check or deployment, or a critical/high alert
 * - time_only_association: cited by a time-window correlation
 * - near_start:            none of the above; closest to the incident start
 */
export const SELECTION_REASONS = ["exact_commit_match", "adverse", "time_only_association", "near_start"] as const;
export type SelectionReason = (typeof SELECTION_REASONS)[number];

export type PackCorrelationInput = ExactShaCorrelation | TimeWindowCorrelation;

export interface EvidenceItem {
  /** The event ID; the only identifier a report may cite. */
  id: string;
  kind: EventKind;
  repositoryId: string;
  occurredAt: string;
  commitSha: string | null;
  /** Seconds from the incident start (negative: before it). */
  secondsFromStart: number;
  adverse: boolean;
  /** One line of text derived from the event; source text is clipped and treated as data. */
  summary: string;
  /** Every reason that applies, in priority order; the first one decided the selection. */
  reasons: SelectionReason[];
}

export interface PackCorrelation {
  rule: PackCorrelationInput["rule"];
  ruleVersion: number;
  strength: PackCorrelationInput["strength"];
  repositoryId: string;
  commitSha: string;
  deploymentId: string;
  explanation: string;
  /** Evidence IDs of the correlation that made it into the pack, in timeline order. */
  evidenceIds: string[];
  /** Evidence IDs of the correlation left out because of the item limit. */
  evidenceOmitted: number;
}

export interface EvidencePack {
  policy: typeof SELECTION_POLICY;
  incident: {
    id: string;
    version: number;
    severity: string;
    status: string;
    startedAt: string;
    evidenceWindow: { from: string; to: string | null };
  };
  limits: { maxItems: number; maxCandidates: number; maxCorrelations: number };
  /** Selected events in timeline order. */
  items: EvidenceItem[];
  /** Correlations the selected events belong to, strongest first. */
  correlations: PackCorrelation[];
  omitted: {
    /** Candidate events not selected. */
    events: number;
    byKind: Partial<Record<EventKind, number>>;
    correlations: number;
    /** True when the window held more events than were read, so `events` is a lower bound. */
    candidatesTruncated: boolean;
  };
}

const ADVERSE_CHECK = new Set(["failure", "timed_out"]);
const ADVERSE_DEPLOY = new Set(["failure", "error"]);
const ADVERSE_ALERT = new Set(["critical", "high"]);

export function isAdverse(event: NormalizedEvent): boolean {
  switch (event.kind) {
    case "check_run.completed":
      return ADVERSE_CHECK.has(event.data.conclusion);
    case "deployment.status":
      return ADVERSE_DEPLOY.has(event.data.state);
    case "alert.triggered":
      return ADVERSE_ALERT.has(event.data.severity);
    default:
      return false;
  }
}

/** Removes control characters, collapses whitespace and cuts to `max` code points. */
export function clipText(text: string, max = MAX_SUMMARY_CHARS): string {
  const clean = text.replace(/\p{Cc}/gu, " ").replace(/\s+/g, " ").trim();
  const chars = [...clean];
  return chars.length <= max ? clean : `${chars.slice(0, max - 1).join("")}…`;
}

export function describeEvent(event: NormalizedEvent): string {
  switch (event.kind) {
    case "pull_request.merged":
      return `PR #${event.data.number} "${clipText(event.data.title, 160)}" by ${clipText(event.data.author, 40)} merged into ${clipText(event.data.baseBranch, 40)} (commit ${shortSha(event.commitSha)})`;
    case "check_run.completed":
      return `Check ${clipText(event.data.name, 80)} completed: ${event.data.conclusion} (commit ${shortSha(event.commitSha)})`;
    case "deployment.status":
      return `Deployment ${clipText(event.data.deploymentId, 60)} to ${clipText(event.data.environment, 40)}: ${event.data.state} (commit ${shortSha(event.commitSha)})`;
    case "alert.triggered":
      return `Alert on ${clipText(event.data.service, 60)} (${event.data.severity}): ${clipText(event.data.summary, 160)}`;
  }
}

function reasonsFor(id: string, event: NormalizedEvent, exact: Set<string>, timeOnly: Set<string>): SelectionReason[] {
  const reasons: SelectionReason[] = [];
  if (exact.has(id)) reasons.push("exact_commit_match");
  if (isAdverse(event)) reasons.push("adverse");
  if (timeOnly.has(id)) reasons.push("time_only_association");
  if (reasons.length === 0) reasons.push("near_start");
  return reasons;
}

/**
 * Chooses at most `maxItems` events for an investigator. Candidates are
 * ranked by their strongest reason, then by distance from the incident start,
 * then by timeline order; the chosen ones are returned in timeline order.
 * Pure and order-independent: the same events and correlations always give
 * the same pack, whatever order they arrive in.
 */
export function selectEvidence(input: {
  incident: EvidencePack["incident"];
  /** Events of the evidence window, plus any event a correlation cites. */
  candidates: readonly EventRecord[];
  candidatesTruncated: boolean;
  correlations: readonly PackCorrelationInput[];
  maxItems?: number;
}): EvidencePack {
  const maxItems = input.maxItems ?? MAX_EVIDENCE_ITEMS;
  const start = Date.parse(input.incident.startedAt);

  const byId = new Map<string, EventRecord>();
  for (const r of input.candidates) byId.set(r.event.id, r);
  const candidates = [...byId.values()].sort((a, b) => compareEvents(a.event, b.event));

  const correlations = input.correlations.slice(0, MAX_PACK_CORRELATIONS);
  const exact = new Set<string>();
  const timeOnly = new Set<string>();
  for (const c of correlations) for (const id of c.evidenceIds) (c.strength === "exact_commit" ? exact : timeOnly).add(id);

  const ranked = candidates.map((record, timelineIndex) => {
    const reasons = reasonsFor(record.event.id, record.event, exact, timeOnly);
    return {
      record,
      reasons,
      rank: SELECTION_REASONS.indexOf(reasons[0]!),
      distance: Math.abs(Date.parse(record.event.occurredAt) - start),
      timelineIndex,
    };
  });
  ranked.sort((a, b) => a.rank - b.rank || a.distance - b.distance || a.timelineIndex - b.timelineIndex);

  const chosen = ranked.slice(0, maxItems).sort((a, b) => a.timelineIndex - b.timelineIndex);
  const selected = new Set(chosen.map((c) => c.record.event.id));

  const byKind: Partial<Record<EventKind, number>> = {};
  for (const r of ranked.slice(maxItems)) byKind[r.record.event.kind] = (byKind[r.record.event.kind] ?? 0) + 1;

  const items = chosen.map(({ record, reasons }): EvidenceItem => {
    const e = record.event;
    return {
      id: e.id,
      kind: e.kind,
      repositoryId: record.repositoryId,
      occurredAt: new Date(e.occurredAt).toISOString(),
      commitSha: e.commitSha,
      secondsFromStart: Math.round((Date.parse(e.occurredAt) - start) / 1000),
      adverse: isAdverse(e),
      summary: describeEvent(e),
      reasons,
    };
  });

  const timelinePosition = new Map(candidates.map((r, i) => [r.event.id, i]));
  const packCorrelations = correlations
    .map((c): PackCorrelation => {
      const kept = c.evidenceIds
        .filter((id) => selected.has(id))
        .sort((a, b) => timelinePosition.get(a)! - timelinePosition.get(b)!);
      return {
        rule: c.rule,
        ruleVersion: c.ruleVersion,
        strength: c.strength,
        repositoryId: c.repositoryId,
        commitSha: c.commitSha,
        deploymentId: c.deployment.deploymentId,
        explanation: c.explanation,
        evidenceIds: kept,
        evidenceOmitted: new Set(c.evidenceIds).size - kept.length,
      };
    })
    .filter((c) => c.evidenceIds.length > 0);

  return {
    policy: SELECTION_POLICY,
    incident: input.incident,
    limits: { maxItems, maxCandidates: MAX_CANDIDATE_EVENTS, maxCorrelations: MAX_PACK_CORRELATIONS },
    items,
    correlations: packCorrelations,
    omitted: {
      events: Math.max(0, candidates.length - items.length),
      byKind,
      correlations: input.correlations.length - packCorrelations.length,
      candidatesTruncated: input.candidatesTruncated,
    },
  };
}

/** Stable JSON: object keys sorted, so equal packs hash equally however they were built. */
export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value !== null && typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, v]) => v !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

/** SHA-256 (hex) of the pack's canonical JSON. */
export function evidenceDigest(pack: EvidencePack): string {
  return createHash("sha256").update(canonicalJson(pack)).digest("hex");
}
