import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { requireMembership } from "../auth/guard.js";
import {
  checkAlreadyReviewed,
  checkNotFound,
  incidentNotFound,
  invalidCursor,
  invalidInvestigationReport,
  invalidRequest,
  investigationNotFound,
  investigationOutdated,
} from "../errors.js";
import { looksLikeId, newId } from "../ids.js";
import { correlateIncident } from "../incidents/correlations.js";
import { evidenceWindow } from "../incidents/lifecycle.js";
import { validateReport } from "../investigator/citations.js";
import {
  MAX_CANDIDATE_EVENTS,
  MAX_PACK_CORRELATIONS,
  evidenceDigest,
  selectEvidence,
  type EvidencePack,
} from "../investigator/evidence.js";
import { MockInvestigator, type Investigator } from "../investigator/mock.js";
import {
  AUDIT_ACTIONS,
  REVIEW_DECISIONS,
  type AuditCursor,
  type AuditEntryRecord,
  type EventRecord,
  type IncidentRecord,
  type InvestigationRunRecord,
  type ReviewDecisionRecord,
  type Store,
} from "../store/types.js";
import { parseBody } from "./validation.js";

type IncidentParams = { workspaceId: string; incidentId: string };
type RunParams = IncidentParams & { runId: string };
type CheckParams = RunParams & { checkId: string };

export const MAX_REVIEW_NOTE_LENGTH = 1000;

/** A rejection needs a note saying why; an acceptance may have one. */
const ReviewDecisionBody = z
  .object({
    decision: z.enum(REVIEW_DECISIONS),
    note: z
      .string()
      .trim()
      .max(MAX_REVIEW_NOTE_LENGTH)
      .optional()
      .transform((v) => (v === undefined || v === "" ? null : v)),
  })
  .strict()
  .refine((b) => b.decision !== "rejected" || b.note !== null, {
    path: ["note"],
    message: "A rejection needs a note saying why.",
  });

export const reviewDecisionView = (d: ReviewDecisionRecord) => ({
  id: d.id,
  investigationRunId: d.investigationRunId,
  checkId: d.checkId,
  decision: d.decision,
  note: d.note,
  incidentVersion: d.incidentVersion,
  decidedById: d.decidedById,
  decidedAt: d.decidedAt.toISOString(),
});

/** Each suggested check with its decision (null while pending), in report order. */
function reviewState(run: InvestigationRunRecord, decisions: ReviewDecisionRecord[]) {
  const byCheck = new Map(decisions.map((d) => [d.checkId, d]));
  const checks = run.report.suggestedChecks.map((c) => {
    const d = byCheck.get(c.id);
    return { checkId: c.id, title: c.title, decision: d === undefined ? null : reviewDecisionView(d) };
  });
  const count = (v: string) => decisions.filter((d) => d.decision === v).length;
  return {
    checks,
    counts: { pending: checks.length - decisions.length, accepted: count("accepted"), rejected: count("rejected") },
  };
}

const AuditQuery = z
  .object({
    limit: z.coerce.number().int().min(1).max(100).default(50),
    cursor: z.string().min(1).max(512).optional(),
    action: z.enum(AUDIT_ACTIONS).optional(),
    investigationRunId: z.string().regex(/^inv_[a-z0-9_]{1,64}$/).optional(),
  })
  .strict();

export const auditEntryView = (e: AuditEntryRecord) => ({
  id: e.id,
  action: e.action,
  actorId: e.actorId,
  investigationRunId: e.investigationRunId,
  checkId: e.checkId,
  details: e.details,
  occurredAt: e.occurredAt.toISOString(),
});

export function encodeAuditCursor(e: AuditEntryRecord): string {
  return Buffer.from(JSON.stringify([e.occurredAt.toISOString(), e.id])).toString("base64url");
}

/** Returns null for anything that is not a cursor this API issued. */
export function decodeAuditCursor(cursor: string): AuditCursor | null {
  try {
    const parsed: unknown = JSON.parse(Buffer.from(cursor, "base64url").toString("utf8"));
    if (!Array.isArray(parsed) || parsed.length !== 2 || !parsed.every((p) => typeof p === "string")) return null;
    const [occurredAt, id] = parsed as [string, string];
    if (Number.isNaN(Date.parse(occurredAt)) || new Date(occurredAt).toISOString() !== occurredAt) return null;
    if (!looksLikeId("aud", id)) return null;
    return { occurredAt, id };
  } catch {
    return null;
  }
}

const CreateInvestigationBody = z.object({ investigator: z.enum(["mock"]).default("mock") }).strict();

const ListInvestigationsQuery = z
  .object({ limit: z.coerce.number().int().min(1).max(50).default(20) })
  .strict();

export const investigationView = (r: InvestigationRunRecord) => ({
  id: r.id,
  incidentId: r.incidentId,
  incidentVersion: r.incidentVersion,
  investigator: { name: r.investigator, version: r.investigatorVersion },
  evidenceDigest: r.evidenceDigest,
  evidence: r.evidence,
  report: r.report,
  requestedById: r.requestedById,
  createdAt: r.createdAt.toISOString(),
});

/** List entries leave out the pack and the report body. */
const investigationSummary = (r: InvestigationRunRecord) => ({
  id: r.id,
  incidentId: r.incidentId,
  incidentVersion: r.incidentVersion,
  investigator: { name: r.investigator, version: r.investigatorVersion },
  evidenceDigest: r.evidenceDigest,
  summary: r.report.summary,
  counts: {
    evidenceItems: r.evidence.items.length,
    findings: r.report.findings.length,
    suggestedChecks: r.report.suggestedChecks.length,
  },
  requestedById: r.requestedById,
  createdAt: r.createdAt.toISOString(),
});

/**
 * Reads the incident's candidate evidence and selects the pack. Events a
 * correlation cites but the bounded read missed (a very busy window) are
 * looked up by ID, so the strongest evidence is never lost to the read limit.
 */
export async function buildEvidencePack(store: Store, incident: IncidentRecord): Promise<EvidencePack> {
  const window = evidenceWindow(incident);
  const rows = await store.listEvents(incident.workspaceId, {
    repositoryIds: incident.repositoryIds,
    occurredFrom: window.from,
    ...(window.to === null ? {} : { occurredTo: window.to }),
    limit: MAX_CANDIDATE_EVENTS + 1,
  });
  const candidatesTruncated = rows.length > MAX_CANDIDATE_EVENTS;
  const candidates: EventRecord[] = rows.slice(0, MAX_CANDIDATE_EVENTS);
  const { correlations } = await correlateIncident(store, incident);

  if (candidatesTruncated) {
    const have = new Set(candidates.map((r) => r.event.id));
    for (const c of correlations.slice(0, MAX_PACK_CORRELATIONS)) {
      for (const id of c.evidenceIds) {
        if (have.has(id)) continue;
        const found = await store.findEvent(incident.workspaceId, id);
        if (found !== null) candidates.push(found);
        have.add(id);
      }
    }
  }

  return selectEvidence({
    incident: {
      id: incident.id,
      version: incident.version,
      severity: incident.severity,
      status: incident.status,
      startedAt: incident.startedAt.toISOString(),
      evidenceWindow: { from: window.from.toISOString(), to: window.to?.toISOString() ?? null },
    },
    candidates,
    candidatesTruncated,
    correlations,
  });
}

export function registerInvestigationRoutes(
  app: FastifyInstance,
  store: Store,
  investigators: Record<"mock", Investigator> = { mock: new MockInvestigator() },
): void {
  const base = "/v1/workspaces/:workspaceId/incidents/:incidentId/investigations";

  async function loadIncident(workspaceId: string, incidentId: string) {
    const incident = looksLikeId("inc", incidentId) ? await store.findIncident(workspaceId, incidentId) : null;
    if (incident === null) throw incidentNotFound();
    return incident;
  }

  // Runs an investigator over a bounded evidence pack, validates the report's
  // citations against the pack (502 `invalid_investigation_report`, nothing
  // stored) and stores the result.
  // The same incident version and the same evidence give back the stored run
  // (200, `reused: true`) instead of a second report.
  app.post<{ Params: IncidentParams }>(base, async (request, reply) => {
    const { workspaceId, incidentId } = request.params;
    const { user } = await requireMembership(request, store, workspaceId, "maintainer");
    const body = parseBody(CreateInvestigationBody, request.body);
    const incident = await loadIncident(workspaceId, incidentId);

    const investigator = investigators[body.investigator];
    const evidence = await buildEvidencePack(store, incident);
    const digest = evidenceDigest(evidence);
    // The report is untrusted output: it is stored only if every citation
    // points at an event of this pack.
    const checked = validateReport(await investigator.investigate(evidence), evidence);
    if (!checked.ok) {
      request.log.warn(
        { investigator: investigator.name, issues: checked.issues.map((i) => i.code) },
        "investigation report rejected",
      );
      throw invalidInvestigationReport({
        investigator: { name: investigator.name, version: investigator.version },
        issues: checked.issues,
        issuesOmitted: checked.issuesOmitted,
      });
    }
    const runId = newId("inv");
    const result = await store.createInvestigationRun(
      {
        id: runId,
        workspaceId,
        incidentId,
        incidentVersion: incident.version,
        investigator: investigator.name,
        investigatorVersion: investigator.version,
        evidenceDigest: digest,
        evidence,
        report: checked.report,
        requestedById: user.id,
      },
      {
        id: newId("aud"),
        workspaceId,
        incidentId,
        action: "investigation.created",
        actorId: user.id,
        investigationRunId: runId,
        checkId: null,
        details: {
          incidentVersion: incident.version,
          investigator: { name: investigator.name, version: investigator.version },
          evidenceDigest: digest,
          suggestedChecks: checked.report.suggestedChecks.map((c) => c.id),
        },
      },
    );
    if (result.outcome === "incident_not_found") throw incidentNotFound();
    reply.code(result.outcome === "created" ? 201 : 200);
    return { data: investigationView(result.run), reused: result.outcome === "existing" };
  });

  app.get<{ Params: IncidentParams }>(base, async (request) => {
    const { workspaceId, incidentId } = request.params;
    await requireMembership(request, store, workspaceId, "viewer");
    await loadIncident(workspaceId, incidentId);
    const parsed = ListInvestigationsQuery.safeParse(request.query ?? {});
    if (!parsed.success) {
      throw invalidRequest(parsed.error.issues.map((i) => ({ path: i.path.join("."), message: i.message })));
    }
    const runs = await store.listInvestigationRuns(workspaceId, incidentId, parsed.data.limit);
    return { data: runs.map(investigationSummary) };
  });

  app.get<{ Params: RunParams }>(`${base}/:runId`, async (request) => {
    const { workspaceId, incidentId, runId } = request.params;
    await requireMembership(request, store, workspaceId, "viewer");
    await loadIncident(workspaceId, incidentId);
    const run = looksLikeId("inv", runId) ? await store.findInvestigationRun(workspaceId, incidentId, runId) : null;
    if (run === null) throw investigationNotFound();
    const decisions = await store.listReviewDecisions(workspaceId, run.id);
    return { data: { ...investigationView(run), review: reviewState(run, decisions) } };
  });

  // The review state of a run's suggested checks.
  app.get<{ Params: RunParams }>(`${base}/:runId/reviews`, async (request) => {
    const { workspaceId, incidentId, runId } = request.params;
    await requireMembership(request, store, workspaceId, "viewer");
    await loadIncident(workspaceId, incidentId);
    const run = looksLikeId("inv", runId) ? await store.findInvestigationRun(workspaceId, incidentId, runId) : null;
    if (run === null) throw investigationNotFound();
    const decisions = await store.listReviewDecisions(workspaceId, run.id);
    return { data: { investigationRunId: run.id, incidentVersion: run.incidentVersion, ...reviewState(run, decisions) } };
  });

  // A maintainer accepts or rejects one suggested check. Accepting records
  // that a person will carry the check out; SignalTrail itself runs nothing.
  // Decisions are final: the same decision again is a replay (200), a
  // different one is 409 `check_already_reviewed`. Only checks of a run made
  // for the incident's current version can be reviewed.
  app.post<{ Params: CheckParams }>(`${base}/:runId/checks/:checkId/decision`, async (request, reply) => {
    const { workspaceId, incidentId, runId, checkId } = request.params;
    const { user } = await requireMembership(request, store, workspaceId, "maintainer");
    const body = parseBody(ReviewDecisionBody, request.body);
    await loadIncident(workspaceId, incidentId);
    const run = looksLikeId("inv", runId) ? await store.findInvestigationRun(workspaceId, incidentId, runId) : null;
    if (run === null) throw investigationNotFound();
    if (!run.report.suggestedChecks.some((c) => c.id === checkId)) throw checkNotFound();

    const decisionId = newId("rvw");
    const auditBase = {
      workspaceId,
      incidentId,
      actorId: user.id,
      investigationRunId: run.id,
      checkId,
    };
    // A refused attempt is part of the history too: who tried what, and why it
    // was refused. Replays are not recorded again.
    const refused = (reason: string, extra: Record<string, unknown>) =>
      store.appendAuditEntry({
        ...auditBase,
        id: newId("aud"),
        action: "review.refused",
        details: { reason, attempted: { decision: body.decision, note: body.note }, ...extra },
      });

    const result = await store.recordReviewDecision(
      {
        id: decisionId,
        workspaceId,
        incidentId,
        investigationRunId: run.id,
        checkId,
        decision: body.decision,
        note: body.note,
        decidedById: user.id,
      },
      {
        ...auditBase,
        id: newId("aud"),
        action: body.decision === "accepted" ? "review.accepted" : "review.rejected",
        details: { decisionId, incidentVersion: run.incidentVersion, note: body.note },
      },
    );
    if (result.outcome === "not_found") throw investigationNotFound();
    if (result.outcome === "outdated") {
      const versions = {
        runIncidentVersion: result.runIncidentVersion,
        currentIncidentVersion: result.currentIncidentVersion,
      };
      await refused("investigation_outdated", versions);
      throw investigationOutdated(versions);
    }
    const view = reviewDecisionView(result.decision);
    if (result.outcome === "existing") {
      const d = result.decision;
      const same = d.decision === body.decision && d.note === body.note && d.decidedById === user.id;
      if (!same) {
        await refused("check_already_reviewed", { recordedDecisionId: d.id });
        throw checkAlreadyReviewed(view);
      }
      reply.code(200);
      return { data: view, replayed: true };
    }
    request.log.info({ investigationRunId: run.id, checkId, decision: body.decision }, "review decision recorded");
    reply.code(201);
    return { data: view, replayed: false };
  });

  // The incident's review history, newest first: runs requested, decisions
  // and refused review attempts.
  app.get<{ Params: IncidentParams }>("/v1/workspaces/:workspaceId/incidents/:incidentId/audit", async (request) => {
    const { workspaceId, incidentId } = request.params;
    await requireMembership(request, store, workspaceId, "viewer");
    await loadIncident(workspaceId, incidentId);
    const parsed = AuditQuery.safeParse(request.query ?? {});
    if (!parsed.success) {
      throw invalidRequest(parsed.error.issues.map((i) => ({ path: i.path.join("."), message: i.message })));
    }
    const { cursor, limit, ...filters } = parsed.data;
    const before = cursor === undefined ? undefined : decodeAuditCursor(cursor);
    if (before === null) throw invalidCursor();
    const page = await store.listAuditEntries(workspaceId, incidentId, {
      limit: limit + 1,
      ...(before === undefined ? {} : { before }),
      ...filters,
    });
    const last = page[limit - 1];
    return {
      data: page.slice(0, limit).map(auditEntryView),
      nextCursor: page.length > limit && last !== undefined ? encodeAuditCursor(last) : null,
    };
  });
}
