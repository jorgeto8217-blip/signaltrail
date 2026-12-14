import { Prisma, type PrismaClient } from "@prisma/client";
import { NormalizedEventSchema, type NormalizedEvent } from "@signaltrail/contracts";
import type { WorkspaceRole } from "../auth/roles.js";
import { newId } from "../ids.js";
import {
  applyIncidentChanges,
  normalizeRepositoryIds,
  type IncidentChanges,
  type IncidentSeverity,
  type IncidentStatus,
} from "../incidents/lifecycle.js";
import {
  compareMembers,
  repositoryKey,
  DeliveryProcessingError,
  settleDelivery,
  MAX_REQUEUES,
  type JobRecovery,
  type RequeueInput,
  eventRecordedMessage,
  type ClaimOutboxInput,
  type OutboxFailureInput,
  type OutboxMessageRecord,
  type OutboxStatus,
  type DeleteRepositoryResult,
  type DeliveryDecision,
  type DeliveryQuery,
  type DeliveryRecord,
  type EventQuery,
  type CreateIncidentResult,
  type CreateInvestigationRunResult,
  type AuditEntryRecord,
  type AuditQuery,
  type NewAuditEntry,
  type NewReviewDecision,
  type RecordReviewDecisionResult,
  type ReviewDecisionRecord,
  type InvestigationRunRecord,
  type NewInvestigationRun,
  type EventRecord,
  type IncidentQuery,
  type IncidentRecord,
  type InsertEventResult,
  type NewDelivery,
  type NewIncident,
  type PendingDelivery,
  type ProcessingStatus,
  type RecordDeliveryResult,
  type RemoveMemberResult,
  type RepositoryRecord,
  type RoleChangeResult,
  type Store,
  type UpdateIncidentResult,
} from "./types.js";

const repositorySelect = {
  id: true,
  workspaceId: true,
  owner: true,
  name: true,
  createdById: true,
  createdAt: true,
  webhookSecretSetAt: true,
} as const;

interface EventRow {
  workspace_id: string;
  id: string;
  repository_id: string;
  source: string;
  source_id: string;
  kind: string;
  occurred_at: Date;
  repository_owner: string;
  repository_name: string;
  commit_sha: string | null;
  data: unknown;
  delivery_id: string;
  received_at: Date;
  fixture: string | null;
  recorded_at: Date;
}

const eventColumns = Prisma.sql`workspace_id, id, repository_id, source, source_id, kind, occurred_at, repository_owner,
  repository_name, commit_sha, data, delivery_id, received_at, fixture, recorded_at`;

/** Timeline order compared bytewise, matching `compareEvents` for any database collation. */
const timelineKey = Prisma.sql`occurred_at, source COLLATE "C", source_id COLLATE "C", id COLLATE "C"`;

function toEventRecord(row: EventRow): EventRecord {
  const event = NormalizedEventSchema.parse({
    id: row.id,
    workspaceId: row.workspace_id,
    source: row.source,
    sourceId: row.source_id,
    kind: row.kind,
    occurredAt: row.occurred_at.toISOString(),
    repository: { owner: row.repository_owner, name: row.repository_name },
    commitSha: row.commit_sha,
    data: row.data,
    provenance: {
      deliveryId: row.delivery_id,
      receivedAt: row.received_at.toISOString(),
      ...(row.fixture === null ? {} : { fixture: row.fixture }),
    },
  });
  return { event, repositoryId: row.repository_id, recordedAt: row.recorded_at };
}

interface DeliveryRow {
  id: string;
  workspace_id: string;
  repository_id: string;
  delivery_id: string;
  event: string;
  action: string | null;
  payload_sha256: string;
  payload_bytes: number;
  received_at: Date;
  last_received_at: Date;
  receive_count: number;
  processing_status: ProcessingStatus;
  processing_attempts: number;
  processed_at: Date | null;
  processing_note: string | null;
  event_id: string | null;
  retry_after: Date | null;
  attempt_base: number;
  requeue_count: number;
  requeued_at: Date | null;
  requeued_by_id: string | null;
}

const deliveryColumns = Prisma.sql`id, workspace_id, repository_id, delivery_id, event, action, payload_sha256,
  octet_length(payload) AS payload_bytes, received_at, last_received_at, receive_count, processing_status,
  processing_attempts, processed_at, processing_note, event_id, retry_after, attempt_base, requeue_count,
  requeued_at, requeued_by_id`;

function toRecovery(row: {
  attempt_base: number;
  requeue_count: number;
  requeued_at: Date | null;
  requeued_by_id: string | null;
}): JobRecovery {
  return {
    attemptBase: Number(row.attempt_base),
    requeueCount: Number(row.requeue_count),
    requeuedAt: row.requeued_at,
    requeuedById: row.requeued_by_id,
  };
}

function toDeliveryRecord(row: DeliveryRow): DeliveryRecord {
  return {
    id: row.id,
    workspaceId: row.workspace_id,
    repositoryId: row.repository_id,
    deliveryId: row.delivery_id,
    event: row.event,
    action: row.action,
    payloadSha256: row.payload_sha256,
    payloadBytes: Number(row.payload_bytes),
    receivedAt: row.received_at,
    lastReceivedAt: row.last_received_at,
    receiveCount: Number(row.receive_count),
    processing: {
      status: row.processing_status,
      attempts: Number(row.processing_attempts),
      processedAt: row.processed_at,
      note: row.processing_note,
      eventId: row.event_id,
      retryAfter: row.retry_after,
      recovery: toRecovery(row),
    },
  };
}

interface IncidentRow {
  id: string;
  workspace_id: string;
  title: string;
  summary: string | null;
  severity: IncidentSeverity;
  status: IncidentStatus;
  started_at: Date;
  mitigated_at: Date | null;
  resolved_at: Date | null;
  lookback_minutes: number;
  created_by_id: string;
  created_at: Date;
  updated_at: Date;
  version: number;
  repository_ids: string[];
}

/** Repository IDs come back sorted bytewise, like `normalizeRepositoryIds`. */
const incidentColumns = Prisma.sql`i.id, i.workspace_id, i.title, i.summary, i.severity, i.status, i.started_at,
  i.mitigated_at, i.resolved_at, i.lookback_minutes, i.created_by_id, i.created_at, i.updated_at, i.version,
  ARRAY(SELECT r.repository_id FROM incident_repositories r
        WHERE r.workspace_id = i.workspace_id AND r.incident_id = i.id
        ORDER BY r.repository_id COLLATE "C") AS repository_ids`;

function toIncidentRecord(row: IncidentRow): IncidentRecord {
  return {
    id: row.id,
    workspaceId: row.workspace_id,
    title: row.title,
    summary: row.summary,
    severity: row.severity,
    status: row.status,
    startedAt: row.started_at,
    mitigatedAt: row.mitigated_at,
    resolvedAt: row.resolved_at,
    lookbackMinutes: Number(row.lookback_minutes),
    repositoryIds: row.repository_ids,
    createdById: row.created_by_id,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    version: Number(row.version),
  };
}

async function selectIncident(
  db: PrismaClient | Prisma.TransactionClient,
  workspaceId: string,
  incidentId: string,
  lock = false,
): Promise<IncidentRecord | null> {
  const rows = await db.$queryRaw<IncidentRow[]>`
    SELECT ${incidentColumns} FROM incidents i
    WHERE i.workspace_id = ${workspaceId} AND i.id = ${incidentId}
    ${lock ? Prisma.sql`FOR UPDATE` : Prisma.empty}`;
  const [row] = rows;
  return row === undefined ? null : toIncidentRecord(row);
}

interface InvestigationRunRow {
  id: string;
  workspace_id: string;
  incident_id: string;
  incident_version: number;
  investigator: string;
  investigator_version: number;
  evidence_digest: string;
  evidence: unknown;
  report: unknown;
  requested_by_id: string;
  created_at: Date;
}

function toInvestigationRun(row: InvestigationRunRow): InvestigationRunRecord {
  return {
    id: row.id,
    workspaceId: row.workspace_id,
    incidentId: row.incident_id,
    incidentVersion: Number(row.incident_version),
    investigator: row.investigator,
    investigatorVersion: Number(row.investigator_version),
    evidenceDigest: row.evidence_digest,
    evidence: row.evidence as InvestigationRunRecord["evidence"],
    report: row.report as InvestigationRunRecord["report"],
    requestedById: row.requested_by_id,
    createdAt: row.created_at,
  };
}

interface ReviewDecisionRow {
  id: string;
  workspace_id: string;
  incident_id: string;
  investigation_run_id: string;
  check_id: string;
  decision: string;
  note: string | null;
  incident_version: number;
  decided_by_id: string;
  decided_at: Date;
}

function toReviewDecision(row: ReviewDecisionRow): ReviewDecisionRecord {
  return {
    id: row.id,
    workspaceId: row.workspace_id,
    incidentId: row.incident_id,
    investigationRunId: row.investigation_run_id,
    checkId: row.check_id,
    decision: row.decision as ReviewDecisionRecord["decision"],
    note: row.note,
    incidentVersion: Number(row.incident_version),
    decidedById: row.decided_by_id,
    decidedAt: row.decided_at,
  };
}

interface AuditEntryRow {
  id: string;
  workspace_id: string;
  incident_id: string;
  action: string;
  actor_id: string;
  investigation_run_id: string | null;
  check_id: string | null;
  details: Record<string, unknown>;
  occurred_at: Date;
}

function toAuditEntry(row: AuditEntryRow): AuditEntryRecord {
  return {
    id: row.id,
    workspaceId: row.workspace_id,
    incidentId: row.incident_id,
    action: row.action as AuditEntryRecord["action"],
    actorId: row.actor_id,
    investigationRunId: row.investigation_run_id,
    checkId: row.check_id,
    details: row.details,
    occurredAt: row.occurred_at,
  };
}

async function insertAuditEntry(db: Prisma.TransactionClient | PrismaClient, e: NewAuditEntry): Promise<AuditEntryRecord> {
  const rows = await db.$queryRaw<AuditEntryRow[]>`
    INSERT INTO audit_entries (id, workspace_id, incident_id, action, actor_id, investigation_run_id, check_id, details)
    VALUES (${e.id}, ${e.workspaceId}, ${e.incidentId}, ${e.action}, ${e.actorId}, ${e.investigationRunId}, ${e.checkId},
      ${JSON.stringify(e.details)}::jsonb)
    RETURNING *`;
  return toAuditEntry(rows[0]!);
}

function isUniqueViolation(error: unknown): boolean {
  return error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002";
}

function isForeignKeyViolation(error: unknown): boolean {
  return error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2003";
}

/** PostgreSQL store. Owner-count checks lock the workspace row so concurrent demotions cannot remove every owner. */
export class PrismaStore implements Store {
  constructor(private readonly db: PrismaClient) {}

  async findUserByTokenHash(tokenHash: string) {
    const token = await this.db.apiToken.findFirst({
      where: { tokenHash, revokedAt: null },
      select: { user: { select: { id: true, email: true, displayName: true } } },
    });
    return token?.user ?? null;
  }

  async findUserByEmail(email: string) {
    return this.db.user.findUnique({
      // Emails are stored lower-cased (enforced by a CHECK constraint).
      where: { email: email.toLowerCase() },
      select: { id: true, email: true, displayName: true },
    });
  }

  async createWorkspace(input: { id: string; name: string; ownerId: string }) {
    return this.db.workspace.create({
      data: {
        id: input.id,
        name: input.name,
        memberships: { create: { userId: input.ownerId, role: "owner" } },
      },
      select: { id: true, name: true, createdAt: true },
    });
  }

  async findWorkspace(workspaceId: string) {
    return this.db.workspace.findUnique({
      where: { id: workspaceId },
      select: { id: true, name: true, createdAt: true },
    });
  }

  async listWorkspacesForUser(userId: string) {
    const rows = await this.db.membership.findMany({
      where: { userId },
      select: { role: true, workspace: { select: { id: true, name: true, createdAt: true } } },
      orderBy: [{ workspace: { createdAt: "asc" } }, { workspaceId: "asc" }],
    });
    return rows.map((row) => ({ ...row.workspace, role: row.role }));
  }

  async findMembership(workspaceId: string, userId: string) {
    return this.db.membership.findUnique({
      where: { workspaceId_userId: { workspaceId, userId } },
      select: { workspaceId: true, userId: true, role: true, createdAt: true },
    });
  }

  async listMembers(workspaceId: string) {
    const rows = await this.db.membership.findMany({
      where: { workspaceId },
      select: {
        workspaceId: true,
        userId: true,
        role: true,
        createdAt: true,
        user: { select: { email: true, displayName: true } },
      },
    });
    return rows.map(({ user, ...m }) => ({ ...m, ...user })).sort(compareMembers);
  }

  async addMember(workspaceId: string, userId: string, role: WorkspaceRole) {
    try {
      return await this.db.membership.create({
        data: { workspaceId, userId, role },
        select: { workspaceId: true, userId: true, role: true, createdAt: true },
      });
    } catch (error) {
      if (isUniqueViolation(error)) return null;
      throw error;
    }
  }

  async changeRole(workspaceId: string, userId: string, role: WorkspaceRole): Promise<RoleChangeResult> {
    return this.db.$transaction(async (tx) => {
      await lockWorkspace(tx, workspaceId);
      const membership = await tx.membership.findUnique({ where: { workspaceId_userId: { workspaceId, userId } } });
      if (membership === null) return "not_member";
      if (membership.role === "owner" && role !== "owner") {
        const owners = await tx.membership.count({ where: { workspaceId, role: "owner" } });
        if (owners <= 1) return "last_owner";
      }
      await tx.membership.update({ where: { workspaceId_userId: { workspaceId, userId } }, data: { role } });
      return "updated";
    });
  }

  async removeMember(workspaceId: string, userId: string): Promise<RemoveMemberResult> {
    return this.db.$transaction(async (tx) => {
      await lockWorkspace(tx, workspaceId);
      const membership = await tx.membership.findUnique({ where: { workspaceId_userId: { workspaceId, userId } } });
      if (membership === null) return "not_member";
      if (membership.role === "owner") {
        const owners = await tx.membership.count({ where: { workspaceId, role: "owner" } });
        if (owners <= 1) return "last_owner";
      }
      await tx.membership.delete({ where: { workspaceId_userId: { workspaceId, userId } } });
      return "removed";
    });
  }

  async listRepositories(workspaceId: string) {
    return this.db.repositoryConnection.findMany({
      where: { workspaceId },
      select: repositorySelect,
      orderBy: { fullNameKey: "asc" },
    });
  }

  async findRepository(workspaceId: string, repositoryId: string) {
    return this.db.repositoryConnection.findUnique({
      where: { workspaceId_id: { workspaceId, id: repositoryId } },
      select: repositorySelect,
    });
  }

  async createRepository(input: Omit<RepositoryRecord, "createdAt" | "webhookSecretSetAt">) {
    try {
      return await this.db.repositoryConnection.create({
        data: { ...input, fullNameKey: repositoryKey(input.owner, input.name) },
        select: repositorySelect,
      });
    } catch (error) {
      if (isUniqueViolation(error)) return null;
      throw error;
    }
  }

  async setWebhookSecret(workspaceId: string, repositoryId: string, secret: string) {
    const { count } = await this.db.repositoryConnection.updateMany({
      where: { workspaceId, id: repositoryId },
      data: { webhookSecret: secret, webhookSecretSetAt: new Date() },
    });
    return count > 0 ? this.findRepository(workspaceId, repositoryId) : null;
  }

  async findWebhookTarget(repositoryId: string) {
    const row = await this.db.repositoryConnection.findUnique({
      where: { id: repositoryId },
      select: { ...repositorySelect, webhookSecret: true },
    });
    if (row === null) return null;
    const { webhookSecret, ...repository } = row;
    return { repository, secret: webhookSecret };
  }

  async findRepositoryByName(workspaceId: string, owner: string, name: string) {
    return this.db.repositoryConnection.findUnique({
      where: { workspaceId_fullNameKey: { workspaceId, fullNameKey: repositoryKey(owner, name) } },
      select: repositorySelect,
    });
  }

  async deleteRepository(workspaceId: string, repositoryId: string): Promise<DeleteRepositoryResult> {
    try {
      const { count } = await this.db.repositoryConnection.deleteMany({ where: { workspaceId, id: repositoryId } });
      return count > 0 ? "deleted" : "not_found";
    } catch (error) {
      // normalized_events and webhook_deliveries reference the connection with NO ACTION.
      if (isForeignKeyViolation(error)) return "has_events";
      throw error;
    }
  }

  async createIncident(input: NewIncident): Promise<CreateIncidentResult> {
    const { repositoryIds, workspaceId, id, ...fields } = input;
    try {
      return await this.db.$transaction(async (tx) => {
        await tx.incident.create({ data: { ...fields, id, workspaceId } });
        await tx.incidentRepository.createMany({
          data: normalizeRepositoryIds(repositoryIds).map((repositoryId) => ({ workspaceId, incidentId: id, repositoryId })),
        });
        const incident = await selectIncident(tx, workspaceId, id);
        return { outcome: "created" as const, incident: incident! };
      });
    } catch (error) {
      // The composite key to repository_connections rejects IDs from other workspaces.
      if (isForeignKeyViolation(error)) return { outcome: "unknown_repository" };
      throw error;
    }
  }

  async createInvestigationRun(input: NewInvestigationRun, audit: NewAuditEntry): Promise<CreateInvestigationRunResult> {
    try {
      // ON CONFLICT on the natural key: concurrent identical requests store one
      // row. The audit entry is written in the same transaction, only for a new run.
      const created = await this.db.$transaction(async (tx) => {
        const inserted = await tx.$queryRaw<InvestigationRunRow[]>`
          INSERT INTO investigation_runs (id, workspace_id, incident_id, incident_version, investigator,
            investigator_version, evidence_digest, evidence, report, requested_by_id)
          VALUES (${input.id}, ${input.workspaceId}, ${input.incidentId}, ${input.incidentVersion}, ${input.investigator},
            ${input.investigatorVersion}, ${input.evidenceDigest}, ${JSON.stringify(input.evidence)}::jsonb,
            ${JSON.stringify(input.report)}::jsonb, ${input.requestedById})
          ON CONFLICT (workspace_id, incident_id, incident_version, investigator, investigator_version, evidence_digest)
          DO NOTHING
          RETURNING *`;
        if (inserted[0] === undefined) return null;
        await insertAuditEntry(tx, audit);
        return toInvestigationRun(inserted[0]);
      });
      if (created !== null) return { outcome: "created", run: created };
    } catch (error) {
      if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2010" && /23503/.test(error.message)) {
        return { outcome: "incident_not_found" };
      }
      if (isForeignKeyViolation(error)) return { outcome: "incident_not_found" };
      throw error;
    }
    const rows = await this.db.$queryRaw<InvestigationRunRow[]>`
      SELECT * FROM investigation_runs
      WHERE workspace_id = ${input.workspaceId} AND incident_id = ${input.incidentId}
        AND incident_version = ${input.incidentVersion} AND investigator = ${input.investigator}
        AND investigator_version = ${input.investigatorVersion} AND evidence_digest = ${input.evidenceDigest}`;
    if (rows[0] === undefined) throw new Error("investigation run vanished after a conflicting insert");
    return { outcome: "existing", run: toInvestigationRun(rows[0]) };
  }

  async listInvestigationRuns(workspaceId: string, incidentId: string, limit: number) {
    const rows = await this.db.$queryRaw<InvestigationRunRow[]>`
      SELECT * FROM investigation_runs
      WHERE workspace_id = ${workspaceId} AND incident_id = ${incidentId}
      ORDER BY created_at DESC, id COLLATE "C" DESC
      LIMIT ${limit}`;
    return rows.map(toInvestigationRun);
  }

  async findInvestigationRun(workspaceId: string, incidentId: string, runId: string) {
    const rows = await this.db.$queryRaw<InvestigationRunRow[]>`
      SELECT * FROM investigation_runs
      WHERE workspace_id = ${workspaceId} AND incident_id = ${incidentId} AND id = ${runId}`;
    return rows[0] === undefined ? null : toInvestigationRun(rows[0]);
  }

  async recordReviewDecision(input: NewReviewDecision, audit: NewAuditEntry): Promise<RecordReviewDecisionResult> {
    return this.db.$transaction(async (tx): Promise<RecordReviewDecisionResult> => {
      // FOR SHARE: incident updates take FOR UPDATE, so the version cannot
      // move between this read and the insert.
      const incidents = await tx.$queryRaw<{ version: number }[]>`
        SELECT version FROM incidents
        WHERE workspace_id = ${input.workspaceId} AND id = ${input.incidentId}
        FOR SHARE`;
      const runs = await tx.$queryRaw<{ incident_version: number }[]>`
        SELECT incident_version FROM investigation_runs
        WHERE workspace_id = ${input.workspaceId} AND incident_id = ${input.incidentId}
          AND id = ${input.investigationRunId}`;
      if (incidents[0] === undefined || runs[0] === undefined) return { outcome: "not_found" };

      const existing = async () => {
        const rows = await tx.$queryRaw<ReviewDecisionRow[]>`
          SELECT * FROM review_decisions
          WHERE workspace_id = ${input.workspaceId} AND investigation_run_id = ${input.investigationRunId}
            AND check_id = ${input.checkId}`;
        return rows[0] === undefined ? null : toReviewDecision(rows[0]);
      };
      const before = await existing();
      if (before !== null) return { outcome: "existing", decision: before };

      const runVersion = Number(runs[0].incident_version);
      const currentVersion = Number(incidents[0].version);
      if (runVersion !== currentVersion) {
        return { outcome: "outdated", runIncidentVersion: runVersion, currentIncidentVersion: currentVersion };
      }
      // ON CONFLICT: of concurrent first decisions on one check, one row is stored.
      const inserted = await tx.$queryRaw<ReviewDecisionRow[]>`
        INSERT INTO review_decisions (id, workspace_id, incident_id, investigation_run_id, check_id, decision, note,
          incident_version, decided_by_id)
        VALUES (${input.id}, ${input.workspaceId}, ${input.incidentId}, ${input.investigationRunId}, ${input.checkId},
          ${input.decision}, ${input.note}, ${runVersion}, ${input.decidedById})
        ON CONFLICT (workspace_id, investigation_run_id, check_id) DO NOTHING
        RETURNING *`;
      if (inserted[0] !== undefined) {
        await insertAuditEntry(tx, audit);
        return { outcome: "created", decision: toReviewDecision(inserted[0]) };
      }
      const winner = await existing();
      if (winner === null) throw new Error("review decision vanished after a conflicting insert");
      return { outcome: "existing", decision: winner };
    });
  }

  async listReviewDecisions(workspaceId: string, investigationRunId: string) {
    const rows = await this.db.$queryRaw<ReviewDecisionRow[]>`
      SELECT * FROM review_decisions
      WHERE workspace_id = ${workspaceId} AND investigation_run_id = ${investigationRunId}
      ORDER BY decided_at, id COLLATE "C"`;
    return rows.map(toReviewDecision);
  }

  async appendAuditEntry(entry: NewAuditEntry) {
    return insertAuditEntry(this.db, entry);
  }

  async listAuditEntries(workspaceId: string, incidentId: string, query: AuditQuery) {
    const filters = [Prisma.sql`workspace_id = ${workspaceId}`, Prisma.sql`incident_id = ${incidentId}`];
    if (query.action !== undefined) filters.push(Prisma.sql`action = ${query.action}`);
    if (query.investigationRunId !== undefined) filters.push(Prisma.sql`investigation_run_id = ${query.investigationRunId}`);
    const { before } = query;
    if (before !== undefined) {
      filters.push(Prisma.sql`(occurred_at, id COLLATE "C") < (${new Date(before.occurredAt)}::timestamptz, ${before.id})`);
    }
    const rows = await this.db.$queryRaw<AuditEntryRow[]>`
      SELECT * FROM audit_entries
      WHERE ${Prisma.join(filters, " AND ")}
      ORDER BY occurred_at DESC, id COLLATE "C" DESC
      LIMIT ${query.limit}`;
    return rows.map(toAuditEntry);
  }

  async findIncident(workspaceId: string, incidentId: string) {
    return selectIncident(this.db, workspaceId, incidentId);
  }

  async listIncidents(workspaceId: string, query: IncidentQuery) {
    const filters = [Prisma.sql`i.workspace_id = ${workspaceId}`];
    if (query.status !== undefined) filters.push(Prisma.sql`i.status = ${query.status}`);
    if (query.severity !== undefined) filters.push(Prisma.sql`i.severity = ${query.severity}`);
    if (query.repositoryId !== undefined) {
      filters.push(Prisma.sql`EXISTS (SELECT 1 FROM incident_repositories r
        WHERE r.workspace_id = i.workspace_id AND r.incident_id = i.id AND r.repository_id = ${query.repositoryId})`);
    }
    if (query.text !== undefined) {
      // strpos instead of LIKE: the text is matched literally, nothing to escape.
      filters.push(Prisma.sql`(i.id = ${query.text}
        OR strpos(lower(i.title), lower(${query.text})) > 0
        OR strpos(lower(coalesce(i.summary, '')), lower(${query.text})) > 0)`);
    }
    if (query.commitSha !== undefined) {
      // Same window as evidenceWindow(): start − lookback … resolvedAt, both inclusive.
      filters.push(Prisma.sql`EXISTS (SELECT 1 FROM incident_repositories r
        JOIN normalized_events e ON e.workspace_id = r.workspace_id AND e.repository_id = r.repository_id
        WHERE r.workspace_id = i.workspace_id AND r.incident_id = i.id
          AND e.commit_sha = ${query.commitSha}
          AND e.occurred_at >= i.started_at - make_interval(mins => i.lookback_minutes)
          AND (i.resolved_at IS NULL OR e.occurred_at <= i.resolved_at))`);
    }
    const { before } = query;
    if (before !== undefined) {
      filters.push(Prisma.sql`(i.started_at, i.id COLLATE "C") < (${new Date(before.startedAt)}::timestamptz, ${before.id})`);
    }
    const rows = await this.db.$queryRaw<IncidentRow[]>`
      SELECT ${incidentColumns} FROM incidents i
      WHERE ${Prisma.join(filters, " AND ")}
      ORDER BY i.started_at DESC, i.id COLLATE "C" DESC
      LIMIT ${query.limit}`;
    return rows.map(toIncidentRecord);
  }

  async updateIncident(
    workspaceId: string,
    incidentId: string,
    input: { expectedVersion: number; changes: IncidentChanges; now: Date },
  ): Promise<UpdateIncidentResult> {
    try {
      return await this.db.$transaction(async (tx): Promise<UpdateIncidentResult> => {
        const current = await selectIncident(tx, workspaceId, incidentId, true);
        if (current === null) return { outcome: "not_found" };
        if (current.version !== input.expectedVersion) return { outcome: "stale", incident: current };
        const result = applyIncidentChanges(current, input.changes, input.now);
        if (result.outcome === "invalid_transition") return { ...result, incident: current };
        if (result.outcome === "unchanged") return { outcome: "unchanged", incident: current };

        const next = result.state;
        await tx.$executeRaw`
          UPDATE incidents SET title = ${next.title}, summary = ${next.summary}, severity = ${next.severity},
            status = ${next.status}, mitigated_at = ${next.mitigatedAt}, resolved_at = ${next.resolvedAt},
            lookback_minutes = ${next.lookbackMinutes}, updated_at = now(), version = version + 1
          WHERE workspace_id = ${workspaceId} AND id = ${incidentId}`;
        if (next.repositoryIds.join(",") !== current.repositoryIds.join(",")) {
          await tx.incidentRepository.deleteMany({
            where: { workspaceId, incidentId, repositoryId: { notIn: next.repositoryIds } },
          });
          await tx.incidentRepository.createMany({
            data: next.repositoryIds.map((repositoryId) => ({ workspaceId, incidentId, repositoryId })),
            skipDuplicates: true,
          });
        }
        const updated = await selectIncident(tx, workspaceId, incidentId);
        return { outcome: "updated", incident: updated! };
      });
    } catch (error) {
      if (isForeignKeyViolation(error)) return { outcome: "unknown_repository" };
      throw error;
    }
  }

  async insertEvent(input: { event: NormalizedEvent; repositoryId: string; fingerprint: string }): Promise<InsertEventResult> {
    // The event and its outbox message commit together or not at all.
    return this.db.$transaction((tx) => insertEventRow(tx, input));
  }

  async listEvents(workspaceId: string, query: EventQuery): Promise<EventRecord[]> {
    const filters = [Prisma.sql`workspace_id = ${workspaceId}`];
    if (query.kind !== undefined) filters.push(Prisma.sql`kind = ${query.kind}`);
    if (query.commitSha !== undefined) filters.push(Prisma.sql`commit_sha = ${query.commitSha}`);
    if (query.repositoryId !== undefined) filters.push(Prisma.sql`repository_id = ${query.repositoryId}`);
    if (query.repositoryIds !== undefined) {
      if (query.repositoryIds.length === 0) return [];
      filters.push(Prisma.sql`repository_id IN (${Prisma.join(query.repositoryIds)})`);
    }
    if (query.occurredFrom !== undefined) filters.push(Prisma.sql`occurred_at >= ${query.occurredFrom}`);
    if (query.occurredTo !== undefined) filters.push(Prisma.sql`occurred_at <= ${query.occurredTo}`);
    const { after } = query;
    if (after !== undefined) {
      filters.push(
        Prisma.sql`(${timelineKey}) > (${new Date(after.occurredAt)}::timestamptz, ${after.source}, ${after.sourceId}, ${after.id})`,
      );
    }
    const rows = await this.db.$queryRaw<EventRow[]>`
      SELECT ${eventColumns} FROM normalized_events
      WHERE ${Prisma.join(filters, " AND ")}
      ORDER BY ${timelineKey}
      LIMIT ${query.limit}`;
    return rows.map(toEventRecord);
  }

  async findEvent(workspaceId: string, eventId: string) {
    const rows = await this.db.$queryRaw<EventRow[]>`
      SELECT ${eventColumns} FROM normalized_events WHERE workspace_id = ${workspaceId} AND id = ${eventId}`;
    const [row] = rows;
    return row === undefined ? null : toEventRecord(row);
  }

  async recordDelivery(input: NewDelivery): Promise<RecordDeliveryResult> {
    // One statement: the unique key serialises concurrent redeliveries, so the
    // first stores the row and the rest bump its counter. The WHERE keeps a
    // delivery ID reused with other content from touching the stored row.
    const upserted = await this.db.$queryRaw<(DeliveryRow & { inserted: boolean })[]>`
      INSERT INTO webhook_deliveries AS d (id, workspace_id, repository_id, delivery_id, event, action, payload, payload_sha256)
      VALUES (${input.id}, ${input.workspaceId}, ${input.repositoryId}, ${input.deliveryId}, ${input.event},
        ${input.action}, ${input.payload}, ${input.payloadSha256})
      ON CONFLICT (workspace_id, repository_id, delivery_id) DO UPDATE
        SET receive_count = d.receive_count + 1,
            last_received_at = GREATEST(d.last_received_at, CURRENT_TIMESTAMP)
        WHERE d.event = EXCLUDED.event AND d.payload_sha256 = EXCLUDED.payload_sha256
      RETURNING ${deliveryColumns}, (xmax = 0) AS inserted`;
    const [row] = upserted;
    if (row !== undefined) {
      const { inserted, ...delivery } = row;
      return { outcome: inserted ? "created" : "duplicate", delivery: toDeliveryRecord(delivery) };
    }

    const existing = await this.db.$queryRaw<DeliveryRow[]>`
      SELECT ${deliveryColumns} FROM webhook_deliveries
      WHERE workspace_id = ${input.workspaceId} AND repository_id = ${input.repositoryId}
        AND delivery_id = ${input.deliveryId}`;
    const [stored] = existing;
    if (stored === undefined) throw new Error("webhook delivery vanished after a conflicting insert");
    return { outcome: "conflict", delivery: toDeliveryRecord(stored) };
  }

  async listDeliveries(workspaceId: string, repositoryId: string, query: DeliveryQuery) {
    const filters = [Prisma.sql`workspace_id = ${workspaceId}`, Prisma.sql`repository_id = ${repositoryId}`];
    const { before } = query;
    if (before !== undefined) {
      filters.push(Prisma.sql`(received_at, id COLLATE "C") < (${new Date(before.receivedAt)}::timestamptz, ${before.id})`);
    }
    const rows = await this.db.$queryRaw<DeliveryRow[]>`
      SELECT ${deliveryColumns} FROM webhook_deliveries
      WHERE ${Prisma.join(filters, " AND ")}
      ORDER BY received_at DESC, id COLLATE "C" DESC
      LIMIT ${query.limit}`;
    return rows.map(toDeliveryRecord);
  }

  async processNextDelivery(decide: (delivery: PendingDelivery) => DeliveryDecision, now: Date) {
    const claim: { id?: string; attempts?: number } = {};
    try {
      return await this.db.$transaction(async (tx) => {
        // The row lock is the claim: SKIP LOCKED lets several workers drain the
        // table without taking the same delivery, and a crash releases it.
        const claimed = await tx.$queryRaw<(PendingDelivery & { payload: Uint8Array })[]>`
          SELECT id, workspace_id AS "workspaceId", repository_id AS "repositoryId", delivery_id AS "deliveryId",
            event, action, payload, received_at AS "receivedAt", processing_attempts AS attempts
          FROM webhook_deliveries
          WHERE processing_status = 'pending' AND (retry_after IS NULL OR retry_after <= ${now})
          ORDER BY received_at, id COLLATE "C"
          LIMIT 1
          FOR UPDATE SKIP LOCKED`;
        const [row] = claimed;
        if (row === undefined) return null;
        claim.id = row.id;
        claim.attempts = Number(row.attempts);

        const decision = decide({ ...row, payload: Buffer.from(row.payload), attempts: Number(row.attempts) });
        const stored =
          decision.outcome === "event"
            ? await insertEventRow(tx, { event: decision.event, repositoryId: row.repositoryId, fingerprint: decision.fingerprint })
            : null;
        const settled = settleDelivery(decision, stored);
        const updated = await tx.$queryRaw<DeliveryRow[]>`
          UPDATE webhook_deliveries
          SET processing_status = ${settled.status}, processing_note = ${settled.note}, event_id = ${settled.eventId},
              processing_attempts = processing_attempts + 1, processed_at = ${now}, retry_after = NULL
          WHERE id = ${row.id}
          RETURNING ${deliveryColumns}`;
        return toDeliveryRecord(updated[0]!);
      });
    } catch (error) {
      if (claim.id !== undefined) throw new DeliveryProcessingError(claim.id, claim.attempts ?? 0, error);
      throw error;
    }
  }

  async recordProcessingError(
    recordId: string,
    input: { note: string; retryAfter: Date; maxAttempts: number; now: Date },
  ) {
    // Only a pending delivery counts the attempt; one that settled meanwhile is left alone.
    const rows = await this.db.$queryRaw<DeliveryRow[]>`
      UPDATE webhook_deliveries
      SET processing_attempts = processing_attempts + 1,
          processing_status = CASE WHEN processing_attempts + 1 - attempt_base >= ${input.maxAttempts} THEN 'failed' ELSE 'pending' END,
          processing_note = CASE WHEN processing_attempts + 1 - attempt_base >= ${input.maxAttempts}
            THEN 'gave up after ' || (processing_attempts + 1 - attempt_base) || ' attempts: ' || ${input.note}
            ELSE ${input.note} END,
          processed_at = CASE WHEN processing_attempts + 1 - attempt_base >= ${input.maxAttempts} THEN ${input.now}::timestamptz ELSE NULL END,
          retry_after = CASE WHEN processing_attempts + 1 - attempt_base >= ${input.maxAttempts} THEN NULL ELSE ${input.retryAfter}::timestamptz END
      WHERE id = ${recordId} AND processing_status = 'pending'
      RETURNING ${deliveryColumns}`;
    const [row] = rows;
    return row === undefined ? null : toDeliveryRecord(row);
  }

  async claimOutboxMessages(input: ClaimOutboxInput): Promise<OutboxMessageRecord[]> {
    const until = new Date(input.now.getTime() + input.leaseMs);
    return this.db.$transaction(async (tx) => {
      // A relay that died during the last allowed attempt leaves an expired
      // claim behind; that message will not be tried again.
      await tx.$executeRaw`
        UPDATE outbox_messages
        SET status = 'failed', claimed_until = NULL,
            last_error = left('claim expired without a result after ' || (attempts - attempt_base) || ' attempts'
              || coalesce(': ' || last_error, ''), 500)
        WHERE status = 'pending' AND attempts - attempt_base >= ${input.maxAttempts}
          AND claimed_until IS NOT NULL AND claimed_until <= ${input.now}`;
      // SKIP LOCKED keeps concurrent relays off the same rows; the lease keeps
      // them off rows another relay is still publishing.
      const rows = await tx.$queryRaw<OutboxRow[]>`
        UPDATE outbox_messages
        SET attempts = attempts + 1, claimed_until = ${until}
        WHERE id IN (
          SELECT id FROM outbox_messages
          WHERE status = 'pending' AND available_at <= ${input.now} AND attempts - attempt_base < ${input.maxAttempts}
            AND (claimed_until IS NULL OR claimed_until <= ${input.now})
          ORDER BY created_at, id COLLATE "C"
          LIMIT ${input.limit}
          FOR UPDATE SKIP LOCKED)
        RETURNING ${outboxColumns}`;
      return rows.map(toOutboxRecord).sort(compareOutbox);
    });
  }

  async markOutboxPublished(messageId: string, attempt: number, now: Date) {
    const rows = await this.db.$queryRaw<OutboxRow[]>`
      UPDATE outbox_messages
      SET status = 'published', published_at = ${now}, claimed_until = NULL
      WHERE id = ${messageId} AND status = 'pending' AND attempts = ${attempt}
      RETURNING ${outboxColumns}`;
    const [row] = rows;
    return row === undefined ? null : toOutboxRecord(row);
  }

  async recordOutboxFailure(messageId: string, attempt: number, input: OutboxFailureInput) {
    // Give up once the attempts since the last requeue reach the limit.
    const rows = await this.db.$queryRaw<OutboxRow[]>`
      UPDATE outbox_messages
      SET status = CASE WHEN attempts - attempt_base >= ${input.maxAttempts} THEN 'failed' ELSE 'pending' END,
          last_error = left(CASE WHEN attempts - attempt_base >= ${input.maxAttempts}
            THEN 'gave up after ' || (attempts - attempt_base) || ' attempts: ' || ${input.error}
            ELSE ${input.error} END, 500),
          claimed_until = NULL,
          available_at = CASE WHEN attempts - attempt_base >= ${input.maxAttempts}
            THEN ${input.now}::timestamptz ELSE ${input.retryAt}::timestamptz END
      WHERE id = ${messageId} AND status = 'pending' AND attempts = ${attempt}
      RETURNING ${outboxColumns}`;
    const [row] = rows;
    return row === undefined ? null : toOutboxRecord(row);
  }

  async listOutboxMessages(workspaceId: string, query: { status?: OutboxStatus; limit: number }) {
    const filters = [Prisma.sql`workspace_id = ${workspaceId}`];
    if (query.status !== undefined) filters.push(Prisma.sql`status = ${query.status}`);
    const rows = await this.db.$queryRaw<OutboxRow[]>`
      SELECT ${outboxColumns} FROM outbox_messages
      WHERE ${Prisma.join(filters, " AND ")}
      ORDER BY created_at, id COLLATE "C"
      LIMIT ${query.limit}`;
    return rows.map(toOutboxRecord);
  }

  async listFailedDeliveries(workspaceId: string, limit: number) {
    const rows = await this.db.$queryRaw<DeliveryRow[]>`
      SELECT ${deliveryColumns} FROM webhook_deliveries
      WHERE workspace_id = ${workspaceId} AND processing_status = 'failed'
      ORDER BY received_at, id COLLATE "C"
      LIMIT ${limit}`;
    return rows.map(toDeliveryRecord);
  }

  async requeueDelivery(workspaceId: string, recordId: string, input: RequeueInput) {
    return this.db.$transaction(async (tx) => {
      // The row lock makes concurrent requeues of one delivery count once.
      const locked = await tx.$queryRaw<DeliveryRow[]>`
        SELECT ${deliveryColumns} FROM webhook_deliveries
        WHERE workspace_id = ${workspaceId} AND id = ${recordId}
        FOR UPDATE`;
      const [row] = locked;
      if (row === undefined) return null;
      const current = toDeliveryRecord(row);
      const refusal = requeueRefusal(current.processing.status, current.processing.recovery);
      if (refusal !== null) return { outcome: refusal, job: current };
      // The note keeps the failure that led here until the next attempt replaces it.
      const updated = await tx.$queryRaw<DeliveryRow[]>`
        UPDATE webhook_deliveries
        SET processing_status = 'pending', processed_at = NULL, retry_after = NULL, event_id = NULL,
            attempt_base = processing_attempts, requeue_count = requeue_count + 1,
            requeued_at = ${input.now}, requeued_by_id = ${input.userId}
        WHERE id = ${recordId}
        RETURNING ${deliveryColumns}`;
      return { outcome: "requeued" as const, job: toDeliveryRecord(updated[0]!) };
    });
  }

  async requeueOutboxMessage(workspaceId: string, messageId: string, input: RequeueInput) {
    return this.db.$transaction(async (tx) => {
      const locked = await tx.$queryRaw<OutboxRow[]>`
        SELECT ${outboxColumns} FROM outbox_messages
        WHERE workspace_id = ${workspaceId} AND id = ${messageId}
        FOR UPDATE`;
      const [row] = locked;
      if (row === undefined) return null;
      const current = toOutboxRecord(row);
      const refusal = requeueRefusal(current.status, current.recovery);
      if (refusal !== null) return { outcome: refusal, job: current };
      const updated = await tx.$queryRaw<OutboxRow[]>`
        UPDATE outbox_messages
        SET status = 'pending', available_at = ${input.now}, claimed_until = NULL,
            attempt_base = attempts, requeue_count = requeue_count + 1,
            requeued_at = ${input.now}, requeued_by_id = ${input.userId}
        WHERE id = ${messageId}
        RETURNING ${outboxColumns}`;
      return { outcome: "requeued" as const, job: toOutboxRecord(updated[0]!) };
    });
  }
}

function requeueRefusal(status: string, recovery: JobRecovery): "not_failed" | "limit_reached" | null {
  if (status !== "failed") return "not_failed";
  return recovery.requeueCount >= MAX_REQUEUES ? "limit_reached" : null;
}

interface OutboxRow {
  id: string;
  workspace_id: string;
  topic: string;
  subject_id: string;
  payload: Record<string, unknown>;
  status: string;
  attempts: number;
  created_at: Date;
  available_at: Date;
  claimed_until: Date | null;
  published_at: Date | null;
  last_error: string | null;
  attempt_base: number;
  requeue_count: number;
  requeued_at: Date | null;
  requeued_by_id: string | null;
}

const outboxColumns = Prisma.sql`id, workspace_id, topic, subject_id, payload, status, attempts, created_at,
  available_at, claimed_until, published_at, last_error, attempt_base, requeue_count, requeued_at, requeued_by_id`;

function toOutboxRecord(row: OutboxRow): OutboxMessageRecord {
  return {
    id: row.id,
    workspaceId: row.workspace_id,
    topic: row.topic as OutboxMessageRecord["topic"],
    subjectId: row.subject_id,
    payload: row.payload,
    status: row.status as OutboxStatus,
    attempts: Number(row.attempts),
    createdAt: row.created_at,
    availableAt: row.available_at,
    claimedUntil: row.claimed_until,
    publishedAt: row.published_at,
    lastError: row.last_error,
    recovery: toRecovery(row),
  };
}

function compareOutbox(a: OutboxMessageRecord, b: OutboxMessageRecord): number {
  return a.createdAt.getTime() - b.createdAt.getTime() || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
}


async function insertEventRow(
  db: Prisma.TransactionClient,
  input: { event: NormalizedEvent; repositoryId: string; fingerprint: string },
): Promise<InsertEventResult> {
  const { event, repositoryId, fingerprint } = input;
  // ON CONFLICT DO NOTHING covers both unique keys (ID and source object) and
  // waits for a concurrent insert of the same event, so racing redeliveries
  // store exactly one row.
  const inserted = await db.$queryRaw<{ id: string }[]>`
    INSERT INTO normalized_events (workspace_id, id, repository_id, source, source_id, kind, occurred_at,
      repository_owner, repository_name, commit_sha, data, delivery_id, received_at, fixture, fingerprint)
    VALUES (${event.workspaceId}, ${event.id}, ${repositoryId}, ${event.source}, ${event.sourceId}, ${event.kind},
      ${new Date(event.occurredAt)}, ${event.repository.owner}, ${event.repository.name}, ${event.commitSha},
      ${JSON.stringify(event.data)}::jsonb, ${event.provenance.deliveryId}, ${new Date(event.provenance.receivedAt)},
      ${event.provenance.fixture ?? null}, ${fingerprint})
    ON CONFLICT DO NOTHING
    RETURNING id`;
  if (inserted.length > 0) {
    const message = eventRecordedMessage(event, repositoryId);
    await db.$executeRaw`
      INSERT INTO outbox_messages (id, workspace_id, topic, subject_id, payload)
      VALUES (${newId("obx")}, ${event.workspaceId}, ${message.topic}, ${message.subjectId},
        ${JSON.stringify(message.payload)}::jsonb)`;
    return { outcome: "created" };
  }

  const existing = await db.$queryRaw<{ id: string; fingerprint: string }[]>`
    SELECT id, fingerprint FROM normalized_events
    WHERE workspace_id = ${event.workspaceId}
      AND (id = ${event.id} OR (source = ${event.source} AND kind = ${event.kind} AND source_id = ${event.sourceId}))
    ORDER BY id`;
  const [only] = existing;
  if (existing.length === 1 && only !== undefined && only.id === event.id && only.fingerprint === fingerprint) {
    return { outcome: "duplicate" };
  }
  return { outcome: "conflict", existingIds: existing.map((row) => row.id) };
}

async function lockWorkspace(tx: Prisma.TransactionClient, workspaceId: string): Promise<void> {
  await tx.$queryRaw`SELECT id FROM workspaces WHERE id = ${workspaceId} FOR UPDATE`;
}
