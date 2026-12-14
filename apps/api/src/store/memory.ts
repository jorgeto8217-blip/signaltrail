import { compareEvents, type NormalizedEvent } from "@signaltrail/contracts";
import type { WorkspaceRole } from "../auth/roles.js";
import { newId } from "../ids.js";
import type { EventCursor } from "../events/canonical.js";
import { applyIncidentChanges, evidenceWindow, normalizeRepositoryIds, type IncidentChanges } from "../incidents/lifecycle.js";
import {
  compareMembers,
  repositoryKey,
  DeliveryProcessingError,
  settleDelivery,
  MAX_REQUEUES,
  noRecovery,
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
  type AuditEntryRecord,
  type AuditQuery,
  type NewAuditEntry,
  type CreateInvestigationRunResult,
  type NewReviewDecision,
  type RecordReviewDecisionResult,
  type ReviewDecisionRecord,
  type InvestigationRunRecord,
  type NewInvestigationRun,
  type EventRecord,
  type IncidentQuery,
  type IncidentRecord,
  type InsertEventResult,
  type MemberRecord,
  type MembershipRecord,
  type NewDelivery,
  type NewIncident,
  type PendingDelivery,
  type RecordDeliveryResult,
  type RemoveMemberResult,
  type RepositoryRecord,
  type RoleChangeResult,
  type Store,
  type UpdateIncidentResult,
  type UserRecord,
  type WorkspaceRecord,
} from "./types.js";

/** In-process store for tests and local experiments. Same rules as the PostgreSQL store. */
export class MemoryStore implements Store {
  private readonly users = new Map<string, UserRecord>();
  private readonly tokens = new Map<string, string>(); // token hash → user ID
  private readonly workspaces = new Map<string, WorkspaceRecord>();
  private readonly memberships = new Map<string, MembershipRecord>(); // "<ws>:<user>"
  private readonly repositories = new Map<string, RepositoryRecord & { key: string; secret: string | null }>();
  private readonly events = new Map<string, EventRecord & { fingerprint: string }>(); // "<ws>:<event id>"
  private readonly eventSources = new Map<string, string>(); // "<ws>:<source>:<kind>:<source id>" → event ID
  private readonly deliveries = new Map<string, DeliveryRecord>(); // "<ws>:<repo>:<delivery id>"
  private readonly payloads = new Map<string, Buffer>(); // delivery record ID → payload
  private readonly outbox = new Map<string, OutboxMessageRecord>(); // message ID
  private readonly claimed = new Set<string>(); // delivery record IDs being processed
  private readonly incidents = new Map<string, IncidentRecord>(); // "<ws>:<incident id>"
  private readonly investigations: InvestigationRunRecord[] = [];
  private readonly reviews: ReviewDecisionRecord[] = [];
  private readonly audit: AuditEntryRecord[] = [];
  private clock = 0;

  /** Test helper: a user plus one API token hash. */
  addUser(user: UserRecord, tokenHash: string): void {
    this.users.set(user.id, { ...user });
    this.tokens.set(tokenHash, user.id);
  }

  /** Strictly increasing timestamps keep ordering deterministic in tests. */
  private now(): Date {
    this.clock += 1;
    return new Date(Date.UTC(2026, 0, 1) + this.clock);
  }

  async findUserByTokenHash(tokenHash: string) {
    const userId = this.tokens.get(tokenHash);
    return userId === undefined ? null : { ...this.users.get(userId)! };
  }

  async findUserByEmail(email: string) {
    const wanted = email.toLowerCase();
    for (const user of this.users.values()) if (user.email.toLowerCase() === wanted) return { ...user };
    return null;
  }

  async createWorkspace(input: { id: string; name: string; ownerId: string }) {
    const workspace = { id: input.id, name: input.name, createdAt: this.now() };
    this.workspaces.set(workspace.id, workspace);
    this.memberships.set(`${workspace.id}:${input.ownerId}`, {
      workspaceId: workspace.id,
      userId: input.ownerId,
      role: "owner",
      createdAt: workspace.createdAt,
    });
    return { ...workspace };
  }

  async findWorkspace(workspaceId: string) {
    const workspace = this.workspaces.get(workspaceId);
    return workspace === undefined ? null : { ...workspace };
  }

  async listWorkspacesForUser(userId: string) {
    return [...this.memberships.values()]
      .filter((m) => m.userId === userId)
      .map((m) => ({ ...this.workspaces.get(m.workspaceId)!, role: m.role }))
      .sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime() || a.id.localeCompare(b.id));
  }

  async findMembership(workspaceId: string, userId: string) {
    const membership = this.memberships.get(`${workspaceId}:${userId}`);
    return membership === undefined ? null : { ...membership };
  }

  async listMembers(workspaceId: string): Promise<MemberRecord[]> {
    return [...this.memberships.values()]
      .filter((m) => m.workspaceId === workspaceId)
      .map((m) => {
        const user = this.users.get(m.userId)!;
        return { ...m, email: user.email, displayName: user.displayName };
      })
      .sort(compareMembers);
  }

  async addMember(workspaceId: string, userId: string, role: WorkspaceRole) {
    const key = `${workspaceId}:${userId}`;
    if (this.memberships.has(key)) return null;
    const membership = { workspaceId, userId, role, createdAt: this.now() };
    this.memberships.set(key, membership);
    return { ...membership };
  }

  private ownerCount(workspaceId: string): number {
    return [...this.memberships.values()].filter((m) => m.workspaceId === workspaceId && m.role === "owner")
      .length;
  }

  async changeRole(workspaceId: string, userId: string, role: WorkspaceRole): Promise<RoleChangeResult> {
    const membership = this.memberships.get(`${workspaceId}:${userId}`);
    if (membership === undefined) return "not_member";
    if (membership.role === "owner" && role !== "owner" && this.ownerCount(workspaceId) === 1) return "last_owner";
    membership.role = role;
    return "updated";
  }

  async removeMember(workspaceId: string, userId: string): Promise<RemoveMemberResult> {
    const key = `${workspaceId}:${userId}`;
    const membership = this.memberships.get(key);
    if (membership === undefined) return "not_member";
    if (membership.role === "owner" && this.ownerCount(workspaceId) === 1) return "last_owner";
    this.memberships.delete(key);
    return "removed";
  }

  async listRepositories(workspaceId: string) {
    return [...this.repositories.values()]
      .filter((r) => r.workspaceId === workspaceId)
      .sort((a, b) => a.key.localeCompare(b.key))
      .map(strip);
  }

  async findRepository(workspaceId: string, repositoryId: string) {
    const repository = this.repositories.get(repositoryId);
    return repository === undefined || repository.workspaceId !== workspaceId ? null : strip(repository);
  }

  async createRepository(input: Omit<RepositoryRecord, "createdAt" | "webhookSecretSetAt">) {
    const key = repositoryKey(input.owner, input.name);
    for (const r of this.repositories.values()) if (r.workspaceId === input.workspaceId && r.key === key) return null;
    const repository = { ...input, key, secret: null, webhookSecretSetAt: null, createdAt: this.now() };
    this.repositories.set(repository.id, repository);
    return strip(repository);
  }

  async setWebhookSecret(workspaceId: string, repositoryId: string, secret: string) {
    const repository = this.repositories.get(repositoryId);
    if (repository === undefined || repository.workspaceId !== workspaceId) return null;
    repository.secret = secret;
    repository.webhookSecretSetAt = this.now();
    return strip(repository);
  }

  async findWebhookTarget(repositoryId: string) {
    const repository = this.repositories.get(repositoryId);
    return repository === undefined ? null : { repository: strip(repository), secret: repository.secret };
  }

  async findRepositoryByName(workspaceId: string, owner: string, name: string) {
    const key = repositoryKey(owner, name);
    for (const r of this.repositories.values()) {
      if (r.workspaceId === workspaceId && r.key === key) return strip(r);
    }
    return null;
  }

  async deleteRepository(workspaceId: string, repositoryId: string): Promise<DeleteRepositoryResult> {
    const repository = this.repositories.get(repositoryId);
    if (repository === undefined || repository.workspaceId !== workspaceId) return "not_found";
    for (const e of this.events.values()) {
      if (e.event.workspaceId === workspaceId && e.repositoryId === repositoryId) return "has_events";
    }
    for (const d of this.deliveries.values()) {
      if (d.workspaceId === workspaceId && d.repositoryId === repositoryId) return "has_events";
    }
    for (const i of this.incidents.values()) {
      if (i.workspaceId === workspaceId && i.repositoryIds.includes(repositoryId)) return "has_events";
    }
    this.repositories.delete(repositoryId);
    return "deleted";
  }

  private connected(workspaceId: string, repositoryIds: readonly string[]): boolean {
    return repositoryIds.every((id) => this.repositories.get(id)?.workspaceId === workspaceId);
  }

  async createIncident(input: NewIncident): Promise<CreateIncidentResult> {
    const repositoryIds = normalizeRepositoryIds(input.repositoryIds);
    if (!this.connected(input.workspaceId, repositoryIds)) return { outcome: "unknown_repository" };
    const now = this.now();
    const incident: IncidentRecord = {
      ...structuredClone(input),
      repositoryIds,
      status: "open",
      mitigatedAt: null,
      resolvedAt: null,
      createdAt: now,
      updatedAt: now,
      version: 1,
    };
    this.incidents.set(`${input.workspaceId}:${input.id}`, incident);
    return { outcome: "created", incident: structuredClone(incident) };
  }

  async findIncident(workspaceId: string, incidentId: string) {
    const incident = this.incidents.get(`${workspaceId}:${incidentId}`);
    return incident === undefined ? null : structuredClone(incident);
  }

  async listIncidents(workspaceId: string, query: IncidentQuery) {
    const { before } = query;
    return [...this.incidents.values()]
      .filter(
        (i) =>
          i.workspaceId === workspaceId &&
          (query.status === undefined || i.status === query.status) &&
          (query.severity === undefined || i.severity === query.severity) &&
          (query.repositoryId === undefined || i.repositoryIds.includes(query.repositoryId)) &&
          (query.text === undefined || matchesText(i, query.text)) &&
          (query.commitSha === undefined || this.hasCommitEvidence(i, query.commitSha)) &&
          (before === undefined || newestFirst(i, before) > 0),
      )
      .sort((a, b) => newestFirst(a, { startedAt: b.startedAt.toISOString(), id: b.id }))
      .slice(0, query.limit)
      .map((i) => structuredClone(i));
  }

  private hasCommitEvidence(incident: IncidentRecord, commitSha: string): boolean {
    const window = evidenceWindow(incident);
    for (const { event, repositoryId } of this.events.values()) {
      if (event.workspaceId !== incident.workspaceId || event.commitSha !== commitSha) continue;
      if (!incident.repositoryIds.includes(repositoryId)) continue;
      const at = Date.parse(event.occurredAt);
      if (at >= window.from.getTime() && (window.to === null || at <= window.to.getTime())) return true;
    }
    return false;
  }

  async updateIncident(
    workspaceId: string,
    incidentId: string,
    input: { expectedVersion: number; changes: IncidentChanges; now: Date },
  ): Promise<UpdateIncidentResult> {
    const key = `${workspaceId}:${incidentId}`;
    const current = this.incidents.get(key);
    if (current === undefined) return { outcome: "not_found" };
    if (current.version !== input.expectedVersion) return { outcome: "stale", incident: structuredClone(current) };
    const result = applyIncidentChanges(current, input.changes, input.now);
    if (result.outcome === "invalid_transition") return { ...result, incident: structuredClone(current) };
    if (result.outcome === "unchanged") return { outcome: "unchanged", incident: structuredClone(current) };
    if (!this.connected(workspaceId, result.state.repositoryIds)) return { outcome: "unknown_repository" };
    const updated: IncidentRecord = {
      ...current,
      ...result.state,
      updatedAt: this.now(),
      version: current.version + 1,
    };
    this.incidents.set(key, updated);
    return { outcome: "updated", incident: structuredClone(updated) };
  }

  async createInvestigationRun(input: NewInvestigationRun, audit: NewAuditEntry): Promise<CreateInvestigationRunResult> {
    if (!this.incidents.has(`${input.workspaceId}:${input.incidentId}`)) return { outcome: "incident_not_found" };
    const existing = this.investigations.find(
      (r) =>
        r.workspaceId === input.workspaceId &&
        r.incidentId === input.incidentId &&
        r.incidentVersion === input.incidentVersion &&
        r.investigator === input.investigator &&
        r.investigatorVersion === input.investigatorVersion &&
        r.evidenceDigest === input.evidenceDigest,
    );
    if (existing !== undefined) return { outcome: "existing", run: structuredClone(existing) };
    const run: InvestigationRunRecord = { ...structuredClone(input), createdAt: this.now() };
    this.investigations.push(run);
    this.audit.push({ ...structuredClone(audit), occurredAt: run.createdAt });
    return { outcome: "created", run: structuredClone(run) };
  }

  async listInvestigationRuns(workspaceId: string, incidentId: string, limit: number) {
    return this.investigations
      .filter((r) => r.workspaceId === workspaceId && r.incidentId === incidentId)
      .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime() || (a.id < b.id ? 1 : a.id > b.id ? -1 : 0))
      .slice(0, limit)
      .map((r) => structuredClone(r));
  }

  async findInvestigationRun(workspaceId: string, incidentId: string, runId: string) {
    const run = this.investigations.find(
      (r) => r.workspaceId === workspaceId && r.incidentId === incidentId && r.id === runId,
    );
    return run === undefined ? null : structuredClone(run);
  }

  async recordReviewDecision(input: NewReviewDecision, audit: NewAuditEntry): Promise<RecordReviewDecisionResult> {
    const run = this.investigations.find(
      (r) => r.workspaceId === input.workspaceId && r.incidentId === input.incidentId && r.id === input.investigationRunId,
    );
    const incident = this.incidents.get(`${input.workspaceId}:${input.incidentId}`);
    if (run === undefined || incident === undefined) return { outcome: "not_found" };
    const existing = this.reviews.find(
      (d) =>
        d.workspaceId === input.workspaceId && d.investigationRunId === input.investigationRunId && d.checkId === input.checkId,
    );
    if (existing !== undefined) return { outcome: "existing", decision: structuredClone(existing) };
    if (incident.version !== run.incidentVersion) {
      return { outcome: "outdated", runIncidentVersion: run.incidentVersion, currentIncidentVersion: incident.version };
    }
    const decision: ReviewDecisionRecord = {
      ...structuredClone(input),
      incidentVersion: run.incidentVersion,
      decidedAt: this.now(),
    };
    this.reviews.push(decision);
    this.audit.push({ ...structuredClone(audit), occurredAt: decision.decidedAt });
    return { outcome: "created", decision: structuredClone(decision) };
  }

  async listReviewDecisions(workspaceId: string, investigationRunId: string) {
    return this.reviews
      .filter((d) => d.workspaceId === workspaceId && d.investigationRunId === investigationRunId)
      .map((d) => structuredClone(d));
  }

  async appendAuditEntry(entry: NewAuditEntry) {
    const stored: AuditEntryRecord = { ...structuredClone(entry), occurredAt: this.now() };
    this.audit.push(stored);
    return structuredClone(stored);
  }

  async listAuditEntries(workspaceId: string, incidentId: string, query: AuditQuery) {
    const newerFirst = (a: AuditEntryRecord, b: AuditEntryRecord) =>
      b.occurredAt.getTime() - a.occurredAt.getTime() || (a.id < b.id ? 1 : a.id > b.id ? -1 : 0);
    const { before } = query;
    return this.audit
      .filter(
        (e) =>
          e.workspaceId === workspaceId &&
          e.incidentId === incidentId &&
          (query.action === undefined || e.action === query.action) &&
          (query.investigationRunId === undefined || e.investigationRunId === query.investigationRunId) &&
          (before === undefined ||
            newerFirst(e, { ...e, occurredAt: new Date(before.occurredAt), id: before.id }) > 0),
      )
      .sort(newerFirst)
      .slice(0, query.limit)
      .map((e) => structuredClone(e));
  }

  async insertEvent(input: { event: NormalizedEvent; repositoryId: string; fingerprint: string }): Promise<InsertEventResult> {
    const { event } = input;
    const idKey = `${event.workspaceId}:${event.id}`;
    const sourceKey = `${event.workspaceId}:${event.source}:${event.kind}:${event.sourceId}`;
    const byId = this.events.get(idKey);
    const bySourceId = this.eventSources.get(sourceKey);

    if (byId === undefined && bySourceId === undefined) {
      this.events.set(idKey, { ...structuredClone(input), recordedAt: this.now() });
      this.eventSources.set(sourceKey, event.id);
      const createdAt = this.now();
      const message: OutboxMessageRecord = {
        id: newId("obx"),
        workspaceId: event.workspaceId,
        ...structuredClone(eventRecordedMessage(event, input.repositoryId)),
        status: "pending",
        attempts: 0,
        createdAt,
        availableAt: createdAt,
        claimedUntil: null,
        publishedAt: null,
        lastError: null,
        recovery: noRecovery(),
      };
      this.outbox.set(message.id, message);
      return { outcome: "created" };
    }
    if (byId !== undefined && bySourceId === event.id && byId.fingerprint === input.fingerprint) {
      return { outcome: "duplicate" };
    }
    const existingIds = [...new Set([byId?.event.id, bySourceId].filter((id): id is string => id !== undefined))];
    return { outcome: "conflict", existingIds: existingIds.sort() };
  }

  async listEvents(workspaceId: string, query: EventQuery): Promise<EventRecord[]> {
    const { after } = query;
    return [...this.events.values()]
      .filter(
        ({ event, repositoryId }) =>
          event.workspaceId === workspaceId &&
          (query.kind === undefined || event.kind === query.kind) &&
          (query.commitSha === undefined || event.commitSha === query.commitSha) &&
          (query.repositoryId === undefined || repositoryId === query.repositoryId) &&
          (query.repositoryIds === undefined || query.repositoryIds.includes(repositoryId)) &&
          (query.occurredFrom === undefined || Date.parse(event.occurredAt) >= query.occurredFrom.getTime()) &&
          (query.occurredTo === undefined || Date.parse(event.occurredAt) <= query.occurredTo.getTime()) &&
          (after === undefined || compareToCursor(event, after) > 0),
      )
      .sort((a, b) => compareEvents(a.event, b.event))
      .slice(0, query.limit)
      .map(publicEvent);
  }

  async findEvent(workspaceId: string, eventId: string) {
    const record = this.events.get(`${workspaceId}:${eventId}`);
    return record === undefined ? null : publicEvent(record);
  }

  async recordDelivery(input: NewDelivery): Promise<RecordDeliveryResult> {
    const key = `${input.workspaceId}:${input.repositoryId}:${input.deliveryId}`;
    const stored = this.deliveries.get(key);
    if (stored === undefined) {
      const { payload, ...rest } = input;
      const receivedAt = this.now();
      const delivery: DeliveryRecord = {
        ...rest,
        payloadBytes: payload.length,
        receivedAt,
        lastReceivedAt: receivedAt,
        receiveCount: 1,
        processing: {
          status: "pending",
          attempts: 0,
          processedAt: null,
          note: null,
          eventId: null,
          retryAfter: null,
          recovery: noRecovery(),
        },
      };
      this.deliveries.set(key, delivery);
      this.payloads.set(delivery.id, Buffer.from(payload));
      return { outcome: "created", delivery: copyDelivery(delivery) };
    }
    if (stored.event !== input.event || stored.payloadSha256 !== input.payloadSha256) {
      return { outcome: "conflict", delivery: copyDelivery(stored) };
    }
    stored.receiveCount += 1;
    stored.lastReceivedAt = this.now();
    return { outcome: "duplicate", delivery: copyDelivery(stored) };
  }

  async listDeliveries(workspaceId: string, repositoryId: string, query: DeliveryQuery) {
    const { before } = query;
    return [...this.deliveries.values()]
      .filter(
        (d) =>
          d.workspaceId === workspaceId &&
          d.repositoryId === repositoryId &&
          (before === undefined || compareDeliveries(d, { receivedAt: new Date(before.receivedAt), id: before.id }) < 0),
      )
      .sort((a, b) => -compareDeliveries(a, b))
      .slice(0, query.limit)
      .map(copyDelivery);
  }

  async processNextDelivery(decide: (delivery: PendingDelivery) => DeliveryDecision, now: Date) {
    const next = [...this.deliveries.values()]
      .filter(
        (d) =>
          d.processing.status === "pending" &&
          !this.claimed.has(d.id) &&
          (d.processing.retryAfter === null || d.processing.retryAfter <= now),
      )
      .sort(compareDeliveries)[0];
    if (next === undefined) return null;

    this.claimed.add(next.id);
    try {
      const decision = decide({
        id: next.id,
        workspaceId: next.workspaceId,
        repositoryId: next.repositoryId,
        deliveryId: next.deliveryId,
        event: next.event,
        action: next.action,
        payload: Buffer.from(this.payloads.get(next.id)!),
        receivedAt: next.receivedAt,
        attempts: next.processing.attempts,
      });
      const stored =
        decision.outcome === "event"
          ? await this.insertEvent({ event: decision.event, repositoryId: next.repositoryId, fingerprint: decision.fingerprint })
          : null;
      const settled = settleDelivery(decision, stored);
      next.processing = {
        ...next.processing,
        ...settled,
        attempts: next.processing.attempts + 1,
        processedAt: now,
        retryAfter: null,
      };
      return copyDelivery(next);
    } catch (error) {
      throw new DeliveryProcessingError(next.id, next.processing.attempts, error);
    } finally {
      this.claimed.delete(next.id);
    }
  }

  async recordProcessingError(
    recordId: string,
    input: { note: string; retryAfter: Date; maxAttempts: number; now: Date },
  ) {
    const delivery = [...this.deliveries.values()].find((d) => d.id === recordId);
    if (delivery === undefined || delivery.processing.status !== "pending") return null;
    const attempts = delivery.processing.attempts + 1;
    const used = attempts - delivery.processing.recovery.attemptBase;
    const giveUp = used >= input.maxAttempts;
    delivery.processing = {
      ...delivery.processing,
      status: giveUp ? "failed" : "pending",
      attempts,
      processedAt: giveUp ? input.now : null,
      note: giveUp ? `gave up after ${used} attempts: ${input.note}` : input.note,
      eventId: null,
      retryAfter: giveUp ? null : input.retryAfter,
    };
    return copyDelivery(delivery);
  }

  async claimOutboxMessages(input: ClaimOutboxInput) {
    const now = input.now.getTime();
    const messages = [...this.outbox.values()].sort(compareOutbox);
    for (const m of messages) {
      const used = m.attempts - m.recovery.attemptBase;
      if (m.status === "pending" && used >= input.maxAttempts && m.claimedUntil !== null && m.claimedUntil.getTime() <= now) {
        m.status = "failed";
        m.claimedUntil = null;
        m.lastError = clipError(
          `claim expired without a result after ${used} attempts${m.lastError === null ? "" : `: ${m.lastError}`}`,
        );
      }
    }
    const due = messages
      .filter(
        (m) =>
          m.status === "pending" &&
          m.availableAt.getTime() <= now &&
          m.attempts - m.recovery.attemptBase < input.maxAttempts &&
          (m.claimedUntil === null || m.claimedUntil.getTime() <= now),
      )
      .slice(0, input.limit);
    for (const m of due) {
      m.attempts += 1;
      m.claimedUntil = new Date(now + input.leaseMs);
    }
    return due.map(copyOutbox);
  }

  async markOutboxPublished(messageId: string, attempt: number, now: Date) {
    const m = this.outbox.get(messageId);
    if (m === undefined || m.status !== "pending" || m.attempts !== attempt) return null;
    Object.assign(m, { status: "published", publishedAt: now, claimedUntil: null });
    return copyOutbox(m);
  }

  async recordOutboxFailure(messageId: string, attempt: number, input: OutboxFailureInput) {
    const m = this.outbox.get(messageId);
    if (m === undefined || m.status !== "pending" || m.attempts !== attempt) return null;
    const used = attempt - m.recovery.attemptBase;
    const giveUp = used >= input.maxAttempts;
    Object.assign(m, {
      status: giveUp ? "failed" : "pending",
      lastError: clipError(giveUp ? `gave up after ${used} attempts: ${input.error}` : input.error),
      claimedUntil: null,
      availableAt: giveUp ? input.now : input.retryAt,
    });
    return copyOutbox(m);
  }

  async listOutboxMessages(workspaceId: string, query: { status?: OutboxStatus; limit: number }) {
    return [...this.outbox.values()]
      .filter((m) => m.workspaceId === workspaceId && (query.status === undefined || m.status === query.status))
      .sort(compareOutbox)
      .slice(0, query.limit)
      .map(copyOutbox);
  }

  async listFailedDeliveries(workspaceId: string, limit: number) {
    return [...this.deliveries.values()]
      .filter((d) => d.workspaceId === workspaceId && d.processing.status === "failed")
      .sort(compareDeliveries)
      .slice(0, limit)
      .map(copyDelivery);
  }

  async requeueDelivery(workspaceId: string, recordId: string, input: RequeueInput) {
    const d = [...this.deliveries.values()].find((x) => x.id === recordId && x.workspaceId === workspaceId);
    if (d === undefined) return null;
    const refusal = requeueRefusal(d.processing.status, d.processing.recovery);
    if (refusal !== null) return { outcome: refusal, job: copyDelivery(d) };
    d.processing = {
      ...d.processing,
      status: "pending",
      processedAt: null,
      retryAfter: null,
      eventId: null,
      recovery: requeued(d.processing.attempts, d.processing.recovery, input),
    };
    return { outcome: "requeued" as const, job: copyDelivery(d) };
  }

  async requeueOutboxMessage(workspaceId: string, messageId: string, input: RequeueInput) {
    const m = this.outbox.get(messageId);
    if (m === undefined || m.workspaceId !== workspaceId) return null;
    const refusal = requeueRefusal(m.status, m.recovery);
    if (refusal !== null) return { outcome: refusal, job: copyOutbox(m) };
    Object.assign(m, {
      status: "pending",
      availableAt: input.now,
      claimedUntil: null,
      recovery: requeued(m.attempts, m.recovery, input),
    });
    return { outcome: "requeued" as const, job: copyOutbox(m) };
  }
}

function requeueRefusal(status: string, recovery: JobRecovery): "not_failed" | "limit_reached" | null {
  if (status !== "failed") return "not_failed";
  return recovery.requeueCount >= MAX_REQUEUES ? "limit_reached" : null;
}

function requeued(attempts: number, recovery: JobRecovery, input: RequeueInput): JobRecovery {
  return { attemptBase: attempts, requeueCount: recovery.requeueCount + 1, requeuedAt: input.now, requeuedById: input.userId };
}

function copyOutbox(m: OutboxMessageRecord): OutboxMessageRecord {
  return structuredClone(m);
}

function compareOutbox(a: OutboxMessageRecord, b: OutboxMessageRecord): number {
  return a.createdAt.getTime() - b.createdAt.getTime() || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
}

function clipError(error: string): string {
  return error.length <= 500 ? error : `${error.slice(0, 499)}…`;
}

function copyDelivery(d: DeliveryRecord): DeliveryRecord {
  return { ...d, processing: { ...d.processing, recovery: { ...d.processing.recovery } } };
}

/** Ascending (receivedAt, id), ids compared bytewise. */
function compareDeliveries(a: { receivedAt: Date; id: string }, b: { receivedAt: Date; id: string }): number {
  return a.receivedAt.getTime() - b.receivedAt.getTime() || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
}

function publicEvent({ fingerprint: _fingerprint, ...record }: EventRecord & { fingerprint: string }): EventRecord {
  return structuredClone(record);
}

function compareToCursor(event: NormalizedEvent, cursor: EventCursor): number {
  return compareEvents(event, { ...event, ...cursor } as NormalizedEvent);
}

function strip({
  key: _key,
  secret: _secret,
  ...repository
}: RepositoryRecord & { key: string; secret: string | null }): RepositoryRecord {
  return { ...repository };
}

/** Negative when `a` comes before the cursor position in newest-first order. */
function newestFirst(a: IncidentRecord, b: { startedAt: string; id: string }): number {
  const at = a.startedAt.getTime();
  const bt = Date.parse(b.startedAt);
  if (at !== bt) return bt - at;
  return a.id < b.id ? 1 : a.id > b.id ? -1 : 0;
}

/** Same rule as the SQL store: `strpos(lower(column), lower(text)) > 0`, or the exact ID. */
function matchesText(i: IncidentRecord, text: string): boolean {
  const needle = text.toLowerCase();
  return (
    i.id === text ||
    i.title.toLowerCase().includes(needle) ||
    (i.summary !== null && i.summary.toLowerCase().includes(needle))
  );
}
