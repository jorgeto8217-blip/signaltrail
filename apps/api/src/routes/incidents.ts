import type { FastifyInstance } from "fastify";
import { EVENT_KINDS } from "@signaltrail/contracts";
import { z } from "zod";
import { requireMembership } from "../auth/guard.js";
import {
  incidentNotFound,
  invalidCursor,
  invalidIncident,
  invalidRequest,
  invalidTransition,
  staleVersion,
} from "../errors.js";
import { decodeCursor, encodeCursor } from "../events/canonical.js";
import { looksLikeId, newId } from "../ids.js";
import {
  DEFAULT_LOOKBACK_MINUTES,
  INCIDENT_SEVERITIES,
  INCIDENT_STATUSES,
  MAX_INCIDENT_REPOSITORIES,
  MAX_LOOKBACK_MINUTES,
  allowedStatuses,
  evidenceWindow,
} from "../incidents/lifecycle.js";
import {
  CORRELATION_CAVEAT,
  EXACT_SHA_RULE,
  commitKey,
  correlateByExactSha,
  deploymentCommits,
  type SameCommitEvents,
} from "../rules/exact-sha.js";
import { TIME_WINDOW_RULE, correlateByTimeWindow } from "../rules/time-window.js";
import type { IncidentCursor, IncidentRecord, Store } from "../store/types.js";
import { eventView } from "./events.js";
import { parseBody } from "./validation.js";

/** How far in the future a start time may be, to allow for clock skew between machines. */
export const START_TIME_SKEW_MS = 5 * 60_000;

const repositoryId = z.string().regex(/^repo_[a-z0-9_]{1,64}$/, "must be a repository ID");
const title = z.string().trim().min(1).max(200);
const summary = z.string().trim().min(1).max(4000).nullable();
const lookbackMinutes = z.number().int().min(0).max(MAX_LOOKBACK_MINUTES);
const repositoryIds = z.array(repositoryId).min(1).max(MAX_INCIDENT_REPOSITORIES);

const CreateIncidentBody = z
  .object({
    title,
    summary: summary.optional(),
    severity: z.enum(INCIDENT_SEVERITIES),
    startedAt: z
      .string()
      .datetime({ offset: true })
      .refine((v) => Date.parse(v) <= Date.now() + START_TIME_SKEW_MS, "must not be in the future"),
    lookbackMinutes: lookbackMinutes.default(DEFAULT_LOOKBACK_MINUTES),
    repositoryIds,
  })
  .strict();

const UpdateIncidentBody = z
  .object({
    version: z.number().int().min(1),
    title: title.optional(),
    summary: summary.optional(),
    severity: z.enum(INCIDENT_SEVERITIES).optional(),
    status: z.enum(INCIDENT_STATUSES).optional(),
    lookbackMinutes: lookbackMinutes.optional(),
    repositoryIds: repositoryIds.optional(),
  })
  .strict()
  .refine((b) => Object.keys(b).some((k) => k !== "version"), "must change at least one field");

const ListIncidentsQuery = z
  .object({
    limit: z.coerce.number().int().min(1).max(100).default(25),
    cursor: z.string().min(1).max(512).optional(),
    status: z.enum(INCIDENT_STATUSES).optional(),
    severity: z.enum(INCIDENT_SEVERITIES).optional(),
    repositoryId: repositoryId.optional(),
  })
  .strict();

const TimelineQuery = z
  .object({
    limit: z.coerce.number().int().min(1).max(200).default(50),
    cursor: z.string().min(1).max(512).optional(),
    kind: z.enum(EVENT_KINDS).optional(),
    repositoryId: repositoryId.optional(),
  })
  .strict();

/** Deployment statuses read from one evidence window; more are reported as `truncated`. */
export const MAX_CORRELATED_DEPLOYMENT_STATUSES = 500;
/** Same-commit events read per (repository, commit); more are reported per correlation. */
export const MAX_SAME_COMMIT_EVENTS = 200;
/** Alerts the time-window rule reads per request. */
export const MAX_CORRELATED_ALERTS = 500;

type WsParams = { workspaceId: string };
type IncidentParams = WsParams & { incidentId: string };

export const incidentView = (i: IncidentRecord) => {
  const window = evidenceWindow(i);
  return {
    id: i.id,
    title: i.title,
    summary: i.summary,
    severity: i.severity,
    status: i.status,
    startedAt: i.startedAt.toISOString(),
    mitigatedAt: i.mitigatedAt?.toISOString() ?? null,
    resolvedAt: i.resolvedAt?.toISOString() ?? null,
    lookbackMinutes: i.lookbackMinutes,
    repositoryIds: i.repositoryIds,
    evidenceWindow: { from: window.from.toISOString(), to: window.to?.toISOString() ?? null },
    allowedStatuses: allowedStatuses(i.status),
    createdById: i.createdById,
    createdAt: i.createdAt.toISOString(),
    updatedAt: i.updatedAt.toISOString(),
    version: i.version,
  };
};

export function encodeIncidentCursor(i: IncidentRecord): string {
  return Buffer.from(JSON.stringify([i.startedAt.toISOString(), i.id])).toString("base64url");
}

/** Returns null for anything that is not a cursor this API issued. */
export function decodeIncidentCursor(cursor: string): IncidentCursor | null {
  try {
    const parsed: unknown = JSON.parse(Buffer.from(cursor, "base64url").toString("utf8"));
    if (!Array.isArray(parsed) || parsed.length !== 2 || !parsed.every((p) => typeof p === "string")) return null;
    const [startedAt, id] = parsed as [string, string];
    if (Number.isNaN(Date.parse(startedAt)) || new Date(startedAt).toISOString() !== startedAt) return null;
    if (!looksLikeId("inc", id)) return null;
    return { startedAt, id };
  } catch {
    return null;
  }
}

/** Every repository must be connected to this workspace; IDs from other workspaces look unknown. */
async function checkRepositories(store: Store, workspaceId: string, ids: readonly string[]): Promise<void> {
  const issues: { path: string; message: string }[] = [];
  for (const [i, id] of ids.entries()) {
    if ((await store.findRepository(workspaceId, id)) === null) {
      issues.push({ path: `repositoryIds.${i}`, message: `${id} is not connected to this workspace` });
    }
  }
  if (issues.length > 0) throw invalidIncident(issues);
}

const disconnectedMeanwhile = () =>
  invalidIncident([{ path: "repositoryIds", message: "a repository was disconnected while saving; reload and try again" }]);

export function registerIncidentRoutes(app: FastifyInstance, store: Store): void {
  app.post<{ Params: WsParams }>("/v1/workspaces/:workspaceId/incidents", async (request, reply) => {
    const { workspaceId } = request.params;
    const { user } = await requireMembership(request, store, workspaceId, "maintainer");
    const body = parseBody(CreateIncidentBody, request.body);
    await checkRepositories(store, workspaceId, body.repositoryIds);

    const result = await store.createIncident({
      id: newId("inc"),
      workspaceId,
      title: body.title,
      summary: body.summary ?? null,
      severity: body.severity,
      startedAt: new Date(body.startedAt),
      lookbackMinutes: body.lookbackMinutes,
      repositoryIds: body.repositoryIds,
      createdById: user.id,
    });
    if (result.outcome === "unknown_repository") throw disconnectedMeanwhile();
    reply.code(201);
    return { data: incidentView(result.incident) };
  });

  app.get<{ Params: WsParams }>("/v1/workspaces/:workspaceId/incidents", async (request) => {
    const { workspaceId } = request.params;
    await requireMembership(request, store, workspaceId, "viewer");
    const parsed = ListIncidentsQuery.safeParse(request.query ?? {});
    if (!parsed.success) {
      throw invalidRequest(parsed.error.issues.map((i) => ({ path: i.path.join("."), message: i.message })));
    }
    const { cursor, limit, ...filters } = parsed.data;
    const before = cursor === undefined ? undefined : decodeIncidentCursor(cursor);
    if (before === null) throw invalidCursor();

    const page = await store.listIncidents(workspaceId, {
      ...filters,
      ...(before === undefined ? {} : { before }),
      limit: limit + 1,
    });
    const items = page.slice(0, limit);
    const last = items.at(-1);
    return {
      data: items.map(incidentView),
      nextCursor: page.length > limit && last !== undefined ? encodeIncidentCursor(last) : null,
    };
  });

  app.get<{ Params: IncidentParams }>("/v1/workspaces/:workspaceId/incidents/:incidentId", async (request) => {
    const { workspaceId, incidentId } = request.params;
    await requireMembership(request, store, workspaceId, "viewer");
    const incident = looksLikeId("inc", incidentId) ? await store.findIncident(workspaceId, incidentId) : null;
    if (incident === null) throw incidentNotFound();
    return { data: incidentView(incident) };
  });

  // The incident's evidence: events from the repositories it covers inside its
  // evidence window, in timeline order, one page at a time. The window is read
  // per request, so pages fetched after a change to the incident follow the
  // new window; `incident.version` tells the client when that happened.
  app.get<{ Params: IncidentParams }>(
    "/v1/workspaces/:workspaceId/incidents/:incidentId/timeline",
    async (request) => {
      const { workspaceId, incidentId } = request.params;
      await requireMembership(request, store, workspaceId, "viewer");
      const incident = looksLikeId("inc", incidentId) ? await store.findIncident(workspaceId, incidentId) : null;
      if (incident === null) throw incidentNotFound();

      const parsed = TimelineQuery.safeParse(request.query ?? {});
      if (!parsed.success) {
        throw invalidRequest(parsed.error.issues.map((i) => ({ path: i.path.join("."), message: i.message })));
      }
      const { cursor, limit, kind, repositoryId: onlyRepository } = parsed.data;
      if (onlyRepository !== undefined && !incident.repositoryIds.includes(onlyRepository)) {
        throw invalidRequest([{ path: "repositoryId", message: "is not covered by this incident" }]);
      }
      const after = cursor === undefined ? undefined : decodeCursor(cursor);
      if (after === null) throw invalidCursor();

      const window = evidenceWindow(incident);
      const page = await store.listEvents(workspaceId, {
        repositoryIds: onlyRepository === undefined ? incident.repositoryIds : [onlyRepository],
        occurredFrom: window.from,
        ...(window.to === null ? {} : { occurredTo: window.to }),
        ...(kind === undefined ? {} : { kind }),
        ...(after === undefined ? {} : { after }),
        limit: limit + 1,
      });
      const items = page.slice(0, limit);
      const last = items.at(-1);
      return {
        data: items.map(eventView),
        nextCursor: page.length > limit && last !== undefined ? encodeCursor(last.event) : null,
        incident: {
          id: incident.id,
          version: incident.version,
          repositoryIds: incident.repositoryIds,
          evidenceWindow: { from: window.from.toISOString(), to: window.to?.toISOString() ?? null },
        },
      };
    },
  );

  // Rule-based correlations for the incident's evidence, recomputed from the
  // stored events on every request (the window and events may change). Each
  // correlation names the rule and version that produced it and the event IDs
  // it was derived from; none of them claims a cause.
  app.get<{ Params: IncidentParams }>(
    "/v1/workspaces/:workspaceId/incidents/:incidentId/correlations",
    async (request) => {
      const { workspaceId, incidentId } = request.params;
      await requireMembership(request, store, workspaceId, "viewer");
      const incident = looksLikeId("inc", incidentId) ? await store.findIncident(workspaceId, incidentId) : null;
      if (incident === null) throw incidentNotFound();
      if (Object.keys((request.query as object | undefined) ?? {}).length > 0) {
        throw invalidRequest([{ path: "", message: "this endpoint takes no query parameters" }]);
      }

      const window = evidenceWindow(incident);
      const statuses = await store.listEvents(workspaceId, {
        repositoryIds: incident.repositoryIds,
        kind: "deployment.status",
        occurredFrom: window.from,
        ...(window.to === null ? {} : { occurredTo: window.to }),
        limit: MAX_CORRELATED_DEPLOYMENT_STATUSES + 1,
      });
      const truncated = statuses.length > MAX_CORRELATED_DEPLOYMENT_STATUSES;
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
        occurredFrom: window.from,
        ...(window.to === null ? {} : { occurredTo: window.to }),
        limit: MAX_CORRELATED_ALERTS + 1,
      });
      const alerts = alertRows.slice(0, MAX_CORRELATED_ALERTS);

      // Exact-commit matches first, then time-only associations: strongest first.
      return {
        data: [
          ...correlateByExactSha({ deploymentStatuses, sameCommit, window }),
          ...correlateByTimeWindow({ deploymentStatuses, alerts, window, startedAt: incident.startedAt }),
        ],
        rules: [EXACT_SHA_RULE, TIME_WINDOW_RULE],
        caveat: CORRELATION_CAVEAT,
        truncated: truncated || alertRows.length > MAX_CORRELATED_ALERTS,
        incident: {
          id: incident.id,
          version: incident.version,
          repositoryIds: incident.repositoryIds,
          evidenceWindow: { from: window.from.toISOString(), to: window.to?.toISOString() ?? null },
        },
      };
    },
  );

  // Partial update with optimistic concurrency: the body carries the version
  // the client read. A request that changes nothing returns `changed: false`
  // and keeps the version, so retries are safe.
  app.patch<{ Params: IncidentParams }>("/v1/workspaces/:workspaceId/incidents/:incidentId", async (request) => {
    const { workspaceId, incidentId } = request.params;
    await requireMembership(request, store, workspaceId, "maintainer");
    const { version, ...changes } = parseBody(UpdateIncidentBody, request.body);
    if (!looksLikeId("inc", incidentId)) throw incidentNotFound();
    if (changes.repositoryIds !== undefined) await checkRepositories(store, workspaceId, changes.repositoryIds);

    const result = await store.updateIncident(workspaceId, incidentId, {
      expectedVersion: version,
      changes,
      now: new Date(),
    });
    switch (result.outcome) {
      case "not_found":
        throw incidentNotFound();
      case "unknown_repository":
        throw disconnectedMeanwhile();
      case "stale":
        throw staleVersion(incidentView(result.incident));
      case "invalid_transition":
        throw invalidTransition(result.from, result.to, allowedStatuses(result.from));
      default:
        return { data: incidentView(result.incident), changed: result.outcome === "updated" };
    }
  });
}
