import type { EventKind, NormalizedEvent } from "@signaltrail/contracts";

/**
 * Server-side client for the SignalTrail API. Pages call it while rendering on
 * the server, so the API token never reaches the browser.
 */

export type IncidentStatus = "open" | "mitigated" | "resolved";
export type IncidentSeverity = "sev1" | "sev2" | "sev3" | "sev4";

export interface Workspace {
  id: string;
  name: string;
  role: "viewer" | "maintainer" | "owner";
  createdAt: string;
}

export interface Repository {
  id: string;
  fullName: string;
}

export interface EvidenceWindow {
  from: string;
  /** Null while the incident is unresolved: the window stays open. */
  to: string | null;
}

export interface Incident {
  id: string;
  title: string;
  summary: string | null;
  severity: IncidentSeverity;
  status: IncidentStatus;
  startedAt: string;
  mitigatedAt: string | null;
  resolvedAt: string | null;
  lookbackMinutes: number;
  repositoryIds: string[];
  evidenceWindow: EvidenceWindow;
  createdAt: string;
  updatedAt: string;
  version: number;
}

export type TimelineEvent = NormalizedEvent & { repositoryId: string; recordedAt: string };

export interface TimelinePage {
  data: TimelineEvent[];
  nextCursor: string | null;
  incident: { id: string; version: number; repositoryIds: string[]; evidenceWindow: EvidenceWindow };
}

export interface IncidentPage {
  data: Incident[];
  nextCursor: string | null;
}

/** The API answered with its error envelope. */
export class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = "ApiError";
  }
}

/** The API could not be reached, or no token is configured. */
export class ApiUnavailableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ApiUnavailableError";
  }
}

const TIMEOUT_MS = 10_000;

function config(): { baseUrl: string; token: string } {
  const token = process.env.SIGNALTRAIL_API_TOKEN?.trim();
  if (!token) throw new ApiUnavailableError("SIGNALTRAIL_API_TOKEN is not set.");
  const baseUrl = (process.env.SIGNALTRAIL_API_URL ?? "http://localhost:4000").replace(/\/+$/, "");
  return { baseUrl, token };
}

async function get<T>(path: string, query: Record<string, string | undefined> = {}): Promise<T> {
  const { baseUrl, token } = config();
  const url = new URL(baseUrl + path);
  for (const [key, value] of Object.entries(query)) {
    if (value !== undefined) url.searchParams.set(key, value);
  }

  let response: Response;
  try {
    response = await fetch(url, {
      headers: { authorization: `Bearer ${token}`, accept: "application/json" },
      cache: "no-store",
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
  } catch {
    throw new ApiUnavailableError(`The SignalTrail API at ${baseUrl} did not answer.`);
  }

  const body: unknown = await response.json().catch(() => null);
  if (!response.ok) {
    const error = (body as { error?: { code?: unknown; message?: unknown } } | null)?.error;
    throw new ApiError(
      response.status,
      typeof error?.code === "string" ? error.code : "unexpected_response",
      typeof error?.message === "string" ? error.message : `The API answered ${response.status}.`,
    );
  }
  return body as T;
}

const ws = (workspaceId: string) => `/v1/workspaces/${encodeURIComponent(workspaceId)}`;

export async function listWorkspaces(): Promise<Workspace[]> {
  return (await get<{ data: Workspace[] }>("/v1/workspaces")).data;
}

export async function getWorkspace(workspaceId: string): Promise<Workspace> {
  return (await get<{ data: Workspace }>(ws(workspaceId))).data;
}

export async function listRepositories(workspaceId: string): Promise<Repository[]> {
  return (await get<{ data: Repository[] }>(`${ws(workspaceId)}/repositories`)).data;
}

export function listIncidents(
  workspaceId: string,
  query: {
    status?: IncidentStatus;
    severity?: IncidentSeverity;
    q?: string;
    commitSha?: string;
    cursor?: string;
    limit?: number;
  },
): Promise<IncidentPage> {
  return get<IncidentPage>(`${ws(workspaceId)}/incidents`, {
    status: query.status,
    severity: query.severity,
    q: query.q,
    commitSha: query.commitSha,
    cursor: query.cursor,
    limit: query.limit?.toString(),
  });
}

export async function getIncident(workspaceId: string, incidentId: string): Promise<Incident> {
  return (await get<{ data: Incident }>(`${ws(workspaceId)}/incidents/${encodeURIComponent(incidentId)}`)).data;
}

export function getTimeline(
  workspaceId: string,
  incidentId: string,
  query: { kind?: EventKind; repositoryId?: string; cursor?: string; limit?: number },
): Promise<TimelinePage> {
  return get<TimelinePage>(`${ws(workspaceId)}/incidents/${encodeURIComponent(incidentId)}/timeline`, {
    kind: query.kind,
    repositoryId: query.repositoryId,
    cursor: query.cursor,
    limit: query.limit?.toString(),
  });
}

export interface CorrelationDeployment {
  deploymentId: string;
  environment: string;
  latestState: string;
  firstStatusAt: string;
  lastStatusAt: string;
  statusEventIds: string[];
  adverse: boolean;
}

interface CorrelationBase {
  ruleVersion: number;
  repositoryId: string;
  commitSha: string;
  deployment: CorrelationDeployment;
  evidenceIds: string[];
  explanation: string;
}

export interface ExactCommitCorrelation extends CorrelationBase {
  rule: "exact_sha";
  strength: "exact_commit";
  matches: { eventId: string; relation: string; adverse: boolean; label: string; summary: string; occurredAt: string }[];
  sameCommitOutsideWindow: number;
  matchesTruncated: boolean;
}

export interface TimeOnlyCorrelation extends CorrelationBase {
  rule: "time_window";
  strength: "time_only";
  parameters: { proximityMinutes: number };
  secondsBeforeStart: number;
  followingAlerts: {
    eventId: string;
    occurredAt: string;
    secondsAfterDeployment: number;
    sameRepository: boolean;
    label: string;
    summary: string;
  }[];
  alertsTruncated: number;
}

export type Correlation = ExactCommitCorrelation | TimeOnlyCorrelation;

export interface CorrelationsAnswer {
  data: Correlation[];
  rules: { id: string; version: number; description: string }[];
  caveat: string;
  truncated: boolean;
  incident: { id: string; version: number; repositoryIds: string[]; evidenceWindow: EvidenceWindow };
}

export function getCorrelations(workspaceId: string, incidentId: string): Promise<CorrelationsAnswer> {
  return get<CorrelationsAnswer>(`${ws(workspaceId)}/incidents/${encodeURIComponent(incidentId)}/correlations`);
}
