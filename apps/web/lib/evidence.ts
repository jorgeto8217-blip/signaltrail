import { EVENT_KINDS, type EventKind } from "@signaltrail/contracts";
import type { IncidentSeverity, IncidentStatus, TimelineEvent } from "./api";

/** Pure helpers for the incident and evidence pages (no I/O, unit tested). */

export const INCIDENT_STATUSES: readonly IncidentStatus[] = ["open", "mitigated", "resolved"];
export const INCIDENT_SEVERITIES: readonly IncidentSeverity[] = ["sev1", "sev2", "sev3", "sev4"];

export const KIND_LABELS: Record<EventKind, string> = {
  "pull_request.merged": "Pull request merged",
  "check_run.completed": "Check run completed",
  "deployment.status": "Deployment status",
  "alert.triggered": "Alert triggered",
};

export const STATUS_LABELS: Record<IncidentStatus, string> = {
  open: "Open",
  mitigated: "Mitigated",
  resolved: "Resolved",
};

const REPOSITORY_ID = /^repo_[a-z0-9_]{1,64}$/;
const ID = /^[a-z]+_[a-z0-9_]{1,64}$/;
const CURSOR = /^[A-Za-z0-9_-]{1,512}$/;

type RawParams = Record<string, string | string[] | undefined>;

/** Next.js gives repeated keys as arrays; only a single value counts. */
function single(params: RawParams, key: string): string | undefined {
  const value = params[key];
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function oneOf<T extends string>(values: readonly T[], value: string | undefined): T | undefined {
  return values.find((v) => v === value);
}

/** Shape-checks an ID taken from the URL before it goes into an API path. */
export function looksLikeId(prefix: string, value: string): boolean {
  return ID.test(value) && value.startsWith(`${prefix}_`);
}

export interface IncidentListParams {
  status?: IncidentStatus;
  severity?: IncidentSeverity;
  /** Search text, trimmed, at most MAX_SEARCH_LENGTH characters. */
  q?: string;
  /** Full lowercase commit SHA. */
  commit?: string;
  cursor?: string;
}

/** Same limit as the API's `q` (UTF-16 code units, like JavaScript string length). */
export const MAX_SEARCH_LENGTH = 100;
const COMMIT_SHA = /^[0-9a-f]{40}$/;

/** Trims; drops blank text and text the API would refuse (too long, control characters). */
export function cleanSearchText(value: string | undefined): string | undefined {
  const text = value?.trim();
  if (text === undefined || text === "" || text.length > MAX_SEARCH_LENGTH) return undefined;
  return /[\u0000-\u001f\u007f]/.test(text) ? undefined : text;
}

/** Accepts a full SHA in either case (as copied from GitHub); anything else is dropped. */
export function cleanCommitSha(value: string | undefined): string | undefined {
  const sha = value?.trim().toLowerCase();
  return sha !== undefined && COMMIT_SHA.test(sha) ? sha : undefined;
}

/** The list's filters as URL query values (no cursor), for links that keep them. */
export function incidentFilterQuery(params: IncidentListParams): Record<string, string | undefined> {
  return { q: params.q, commit: params.commit, status: params.status, severity: params.severity };
}

/** Unknown or malformed values are dropped, so a hand-edited URL still shows a page. */
export function readIncidentListParams(params: RawParams): IncidentListParams {
  const cursor = single(params, "cursor");
  return {
    ...optional("status", oneOf(INCIDENT_STATUSES, single(params, "status"))),
    ...optional("severity", oneOf(INCIDENT_SEVERITIES, single(params, "severity"))),
    ...optional("q", cleanSearchText(single(params, "q"))),
    ...optional("commit", cleanCommitSha(single(params, "commit"))),
    ...optional("cursor", cursor !== undefined && CURSOR.test(cursor) ? cursor : undefined),
  };
}

export interface EvidenceParams {
  kind?: EventKind;
  repositoryId?: string;
  cursor?: string;
  /** Incident version the previous page was read at; set on "Later evidence" links. */
  seenVersion?: number;
  /** An earlier page already showed the "incident started" divider. */
  dividerShown: boolean;
}

export function readEvidenceParams(params: RawParams, coveredRepositoryIds: readonly string[]): EvidenceParams {
  const repositoryId = single(params, "repo");
  const cursor = single(params, "cursor");
  const v = single(params, "v");
  const seenVersion = v !== undefined && /^[1-9][0-9]{0,8}$/.test(v) ? Number(v) : undefined;
  return {
    ...optional("kind", oneOf(EVENT_KINDS, single(params, "kind"))),
    ...optional(
      "repositoryId",
      repositoryId !== undefined && REPOSITORY_ID.test(repositoryId) && coveredRepositoryIds.includes(repositoryId)
        ? repositoryId
        : undefined,
    ),
    ...optional("cursor", cursor !== undefined && CURSOR.test(cursor) ? cursor : undefined),
    ...optional("seenVersion", seenVersion),
    dividerShown: cursor !== undefined && single(params, "started") === "1",
  };
}

function optional<K extends string, V>(key: K, value: V | undefined): { [P in K]?: V } {
  return (value === undefined ? {} : { [key]: value }) as { [P in K]?: V };
}

/** Builds `path?query`, leaving out empty values; keys keep the given order. */
export function hrefWith(path: string, query: Record<string, string | number | undefined>): string {
  const search = new URLSearchParams();
  for (const [key, value] of Object.entries(query)) {
    if (value !== undefined && value !== "") search.set(key, String(value));
  }
  const text = search.toString();
  return text === "" ? path : `${path}?${text}`;
}

/** `2026-11-12T14:03:05.000Z` → `2026-11-12 14:03:05 UTC` (milliseconds only when present). */
export function formatUtc(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  const text = date.toISOString();
  const ms = text.slice(19, 23);
  return `${text.slice(0, 10)} ${text.slice(11, 19)}${ms === ".000" ? "" : ms} UTC`;
}

/** Position of an event relative to the incident start, in words. */
export function formatOffset(occurredAt: string, startedAt: string): string {
  const diff = Date.parse(occurredAt) - Date.parse(startedAt);
  if (Number.isNaN(diff)) return "";
  if (diff === 0) return "at start";
  const seconds = Math.floor(Math.abs(diff) / 1000);
  const days = Math.floor(seconds / 86_400);
  const hours = Math.floor((seconds % 86_400) / 3600);
  const minutes = Math.floor((seconds % 3600) / 60);
  const parts: string[] = [];
  if (days > 0) parts.push(`${days} d`);
  if (hours > 0) parts.push(`${hours} h`);
  if (minutes > 0) parts.push(`${minutes} min`);
  if (parts.length === 0) parts.push(seconds > 0 ? `${seconds} s` : "<1 s");
  return `${parts.join(" ")} ${diff < 0 ? "before" : "after"} start`;
}

export function formatLookback(minutes: number): string {
  if (minutes === 0) return "no lookback";
  const hours = Math.floor(minutes / 60);
  const rest = minutes % 60;
  if (hours === 0) return `${rest} min`;
  return rest === 0 ? `${hours} h` : `${hours} h ${rest} min`;
}

export const shortSha = (sha: string | null): string | null => (sha === null ? null : sha.slice(0, 7));

/** One line that says what happened, from the event's own fields only. */
export function describeEvent(event: TimelineEvent): string {
  switch (event.kind) {
    case "pull_request.merged":
      return `#${event.data.number} “${event.data.title}” by ${event.data.author} into ${event.data.baseBranch}`;
    case "check_run.completed":
      return `${event.data.name}: ${event.data.conclusion.replace("_", " ")}`;
    case "deployment.status":
      return `${event.data.environment} deployment ${event.data.deploymentId}: ${event.data.state.replace("_", " ")}`;
    case "alert.triggered":
      return `${event.data.service} (${event.data.severity}): ${event.data.summary}`;
  }
}

/** Failing outcomes are marked so they stand out in the list (not by colour alone). */
export function isAdverse(event: TimelineEvent): boolean {
  switch (event.kind) {
    case "check_run.completed":
      return event.data.conclusion === "failure" || event.data.conclusion === "timed_out";
    case "deployment.status":
      return event.data.state === "failure" || event.data.state === "error";
    case "alert.triggered":
      return true;
    case "pull_request.merged":
      return false;
  }
}

/**
 * Where the "incident started" divider goes on this page: before the first
 * event at or after the start, unless an earlier page already showed it
 * (`alreadyShown`, carried in the "Later evidence" link). When every event on
 * the last page is before the start, the divider goes after them.
 */
export function startDividerIndex(
  events: readonly Pick<TimelineEvent, "occurredAt">[],
  startedAt: string,
  page: { alreadyShown: boolean; last: boolean },
): number | null {
  if (page.alreadyShown) return null;
  const start = Date.parse(startedAt);
  const index = events.findIndex((e) => Date.parse(e.occurredAt) >= start);
  if (index === -1) return page.last ? events.length : null;
  return index;
}

/** The previous page was read at another incident version, so the evidence window may have moved. */
export const incidentChangedSince = (seenVersion: number | undefined, version: number): boolean =>
  seenVersion !== undefined && seenVersion !== version;
