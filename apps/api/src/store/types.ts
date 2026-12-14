import type { EventKind, NormalizedEvent } from "@signaltrail/contracts";
import type { WorkspaceRole } from "../auth/roles.js";
import type { EventCursor } from "../events/canonical.js";
import type { EvidencePack } from "../investigator/evidence.js";
import type { InvestigationReport } from "../investigator/mock.js";
import type { IncidentChanges, IncidentSeverity, IncidentState, IncidentStatus } from "../incidents/lifecycle.js";

export interface UserRecord {
  id: string;
  email: string;
  displayName: string;
}

export interface WorkspaceRecord {
  id: string;
  name: string;
  createdAt: Date;
}

export interface MembershipRecord {
  workspaceId: string;
  userId: string;
  role: WorkspaceRole;
  createdAt: Date;
}

export interface MemberRecord extends MembershipRecord {
  email: string;
  displayName: string;
}

export interface RepositoryRecord {
  id: string;
  workspaceId: string;
  owner: string;
  name: string;
  createdById: string;
  createdAt: Date;
  /** When the current webhook secret was set; null while webhooks are not configured. */
  webhookSecretSetAt: Date | null;
}

/** What the webhook receiver needs to authenticate a delivery for a repository connection. */
export interface WebhookTarget {
  repository: RepositoryRecord;
  secret: string | null;
}

/** A stored event: the canonical contract event plus where SignalTrail filed it. */
export interface EventRecord {
  event: NormalizedEvent;
  repositoryId: string;
  recordedAt: Date;
}

/**
 * - created:   stored now
 * - duplicate: the same event (same ID, identical content) was already stored
 * - conflict:  the ID or the source object is already stored with different content;
 *              the stored event is kept, `existingIds` names it
 */
export type InsertEventResult =
  | { outcome: "created" | "duplicate" }
  | { outcome: "conflict"; existingIds: string[] };

export interface EventQuery {
  /** Return events strictly after this timeline position. */
  after?: EventCursor;
  limit: number;
  kind?: EventKind;
  commitSha?: string;
  repositoryId?: string;
  /** Only events from one of these repositories; an empty list matches nothing. */
  repositoryIds?: readonly string[];
  /** Only events that occurred at or after this moment. */
  occurredFrom?: Date;
  /** Only events that occurred at or before this moment. */
  occurredTo?: Date;
}

/** A stored webhook delivery, without its payload bytes. */
export interface DeliveryRecord {
  id: string;
  workspaceId: string;
  repositoryId: string;
  /** GitHub's X-GitHub-Delivery GUID; kept when GitHub redelivers. */
  deliveryId: string;
  event: string;
  action: string | null;
  payloadSha256: string;
  payloadBytes: number;
  receivedAt: Date;
  lastReceivedAt: Date;
  /** How many times this delivery arrived, counting the first. */
  receiveCount: number;
  processing: DeliveryProcessing;
}

/**
 * Where a delivery is in normalization:
 * - pending:    waiting for the worker (or for a retry after an error)
 * - normalized: produced the event `eventId`
 * - duplicate:  describes an event another delivery already produced (`eventId`)
 * - ignored:    nothing to record (another action or event type); `note` says why
 * - failed:     the payload cannot be normalized, or retries ran out; `note` says why
 * Every status except pending is final.
 */
export const PROCESSING_STATUSES = ["pending", "normalized", "duplicate", "ignored", "failed"] as const;
export type ProcessingStatus = (typeof PROCESSING_STATUSES)[number];

export interface DeliveryProcessing {
  status: ProcessingStatus;
  /** Normalization attempts so far, successful or not. */
  attempts: number;
  /** When the status became final; null while pending. */
  processedAt: Date | null;
  /** Why it was ignored or failed, or the last error while a retry is pending. */
  note: string | null;
  eventId: string | null;
  /** While pending after an error: not retried before this time. */
  retryAfter: Date | null;
  /** Failed-job recovery: how often a maintainer put it back in the queue, when and who last did. */
  recovery: JobRecovery;
}

/**
 * Failed-job recovery. A failed delivery or outbox message can be put back
 * in the queue by a maintainer (after the cause was fixed); it gets a fresh
 * retry budget (`attemptBase` = attempts when it was requeued, so attempts
 * keep counting forwards) and the requeue is recorded. Requeues are bounded.
 */
export interface JobRecovery {
  /** Attempts made before the last requeue; the retry budget counts from here. */
  attemptBase: number;
  requeueCount: number;
  requeuedAt: Date | null;
  requeuedById: string | null;
}

export const MAX_REQUEUES = 20;

export const noRecovery = (): JobRecovery => ({ attemptBase: 0, requeueCount: 0, requeuedAt: null, requeuedById: null });

/**
 * - requeued:      back to pending with a fresh retry budget
 * - not_failed:    only failed jobs can be requeued (pending ones are still in the queue)
 * - limit_reached: it was requeued `MAX_REQUEUES` times already
 */
export type RequeueResult<T> = { outcome: "requeued" | "not_failed" | "limit_reached"; job: T };

export interface RequeueInput {
  userId: string;
  now: Date;
}

/** A delivery handed to the normalizer, with its exact payload bytes. */
export interface PendingDelivery {
  id: string;
  workspaceId: string;
  repositoryId: string;
  deliveryId: string;
  event: string;
  action: string | null;
  payload: Buffer;
  receivedAt: Date;
  attempts: number;
}

/** What the normalizer decided for one delivery. */
export type DeliveryDecision =
  | { outcome: "event"; event: NormalizedEvent; fingerprint: string }
  | { outcome: "ignored" | "failed"; note: string };

/** Raised when processing a claimed delivery throws; nothing from that attempt is kept. */
export class DeliveryProcessingError extends Error {
  constructor(
    readonly recordId: string,
    /** Attempts the delivery had before this one. */
    readonly previousAttempts: number,
    cause: unknown,
  ) {
    super(`processing webhook delivery ${recordId} failed: ${cause instanceof Error ? cause.message : String(cause)}`, {
      cause,
    });
    this.name = "DeliveryProcessingError";
  }
}

/** The final processing fields for a decision, given what storing its event returned. */
export function settleDelivery(
  decision: DeliveryDecision,
  stored: InsertEventResult | null,
): { status: Exclude<ProcessingStatus, "pending">; note: string | null; eventId: string | null } {
  if (decision.outcome !== "event") return { status: decision.outcome, note: decision.note, eventId: null };
  const eventId = decision.event.id;
  if (stored === null) throw new Error("an event decision needs the insert result");
  if (stored.outcome !== "conflict") {
    return { status: stored.outcome === "created" ? "normalized" : "duplicate", note: null, eventId };
  }
  // Event IDs come from the source object, so the same object seen in another
  // delivery collides on its own ID only: that is a duplicate, not new evidence.
  if (stored.existingIds.length === 1 && stored.existingIds[0] === eventId) {
    return { status: "duplicate", note: "already recorded from another delivery", eventId };
  }
  return { status: "failed", note: `conflicts with stored events ${stored.existingIds.join(", ")}`, eventId: null };
}

/**
 * Outbox: messages written in the same transaction as the change they
 * describe, then handed to a publisher by the relay. A message is never lost
 * once its change is committed; it may be published more than once (a relay
 * that dies after publishing but before recording it), so consumers dedupe by
 * message ID.
 *
 * - pending:   waiting for the relay (or for a retry after a publish error)
 * - published: the publisher accepted it (final)
 * - failed:    retries ran out; `lastError` says why (final)
 */
export const OUTBOX_TOPICS = ["timeline.event_recorded"] as const;
export type OutboxTopic = (typeof OUTBOX_TOPICS)[number];
export const OUTBOX_STATUSES = ["pending", "published", "failed"] as const;
export type OutboxStatus = (typeof OUTBOX_STATUSES)[number];

export interface OutboxMessageRecord {
  id: string;
  workspaceId: string;
  topic: OutboxTopic;
  /** What the message is about (the event ID); one message per topic and subject. */
  subjectId: string;
  payload: Record<string, unknown>;
  status: OutboxStatus;
  /** Publish attempts so far, counted when the relay claims the message. */
  attempts: number;
  createdAt: Date;
  /** Not claimed before this time (retry backoff). */
  availableAt: Date;
  /** While a relay holds the message: others leave it alone until this time. */
  claimedUntil: Date | null;
  publishedAt: Date | null;
  lastError: string | null;
  recovery: JobRecovery;
}

/** The outbox message a stored event produces; written only when the event is new. */
export function eventRecordedMessage(event: NormalizedEvent, repositoryId: string) {
  return {
    topic: "timeline.event_recorded" as const,
    subjectId: event.id,
    payload: {
      eventId: event.id,
      kind: event.kind,
      repositoryId,
      commitSha: event.commitSha,
      occurredAt: event.occurredAt,
    },
  };
}

export interface ClaimOutboxInput {
  now: Date;
  /** How long the claim holds before another relay may take the message. */
  leaseMs: number;
  limit: number;
  /**
   * Messages that already had this many attempts (since their last requeue)
   * are not claimed again; one whose last claim expired without a result is
   * marked failed instead.
   */
  maxAttempts: number;
}

/** A publish error on the attempt `attempt` (the claim's attempt number). */
export interface OutboxFailureInput {
  error: string;
  now: Date;
  retryAt: Date;
  maxAttempts: number;
}

export interface NewDelivery {
  id: string;
  workspaceId: string;
  repositoryId: string;
  deliveryId: string;
  event: string;
  action: string | null;
  payload: Buffer;
  payloadSha256: string;
}

/**
 * - created:   stored now
 * - duplicate: the same delivery (ID, event and payload) was already stored;
 *              its receive count went up
 * - conflict:  the delivery ID is already stored with a different event or payload;
 *              the stored delivery is kept unchanged
 */
export type RecordDeliveryResult = { outcome: "created" | "duplicate" | "conflict"; delivery: DeliveryRecord };

/** Newest first: (receivedAt, id) descending. */
export interface DeliveryCursor {
  receivedAt: string;
  id: string;
}

export interface DeliveryQuery {
  /** Return deliveries strictly older than this position. */
  before?: DeliveryCursor;
  limit: number;
}

export type DeleteRepositoryResult = "deleted" | "not_found" | "has_events";

export interface IncidentRecord extends IncidentState {
  id: string;
  workspaceId: string;
  createdById: string;
  createdAt: Date;
  updatedAt: Date;
  /** Starts at 1 and goes up by one with every change; writers send the version they read. */
  version: number;
}

export type NewIncident = Omit<IncidentRecord, "status" | "mitigatedAt" | "resolvedAt" | "createdAt" | "updatedAt" | "version">;

/** Newest first: (startedAt, id) descending. */
export interface IncidentCursor {
  startedAt: string;
  id: string;
}

export interface IncidentQuery {
  /** Return incidents strictly older than this position. */
  before?: IncidentCursor;
  limit: number;
  status?: IncidentStatus;
  severity?: IncidentSeverity;
  repositoryId?: string;
  /**
   * Literal text, matched case-insensitively inside the title or summary, or
   * equal to the incident ID. No wildcards: `%` and `_` are plain characters.
   */
  text?: string;
  /**
   * Only incidents whose evidence includes an event on exactly this commit:
   * an event of a covered repository inside the incident's evidence window.
   */
  commitSha?: string;
}

/**
 * - unknown_repository: a repository ID is not connected to this workspace
 *   (checked again inside the write, so a concurrent disconnect cannot slip through)
 */
export type CreateIncidentResult =
  | { outcome: "created"; incident: IncidentRecord }
  | { outcome: "unknown_repository" };

/**
 * - updated / unchanged: `incident` is the stored state afterwards
 * - stale:              `expectedVersion` is not the stored version; nothing changed
 * - invalid_transition: the status cannot move there from the stored status
 */
export type UpdateIncidentResult =
  | { outcome: "updated" | "unchanged" | "stale"; incident: IncidentRecord }
  | { outcome: "invalid_transition"; incident: IncidentRecord; from: IncidentStatus; to: IncidentStatus }
  | { outcome: "not_found" | "unknown_repository" };

/** One investigator run over an incident's evidence pack. Append-only. */
export interface InvestigationRunRecord {
  id: string;
  workspaceId: string;
  incidentId: string;
  /** The incident version the evidence was selected for. */
  incidentVersion: number;
  investigator: string;
  investigatorVersion: number;
  /** SHA-256 (hex) of the evidence pack's canonical JSON. */
  evidenceDigest: string;
  evidence: EvidencePack;
  report: InvestigationReport;
  requestedById: string;
  createdAt: Date;
}

export type NewInvestigationRun = Omit<InvestigationRunRecord, "createdAt">;

/**
 * - created:  stored now
 * - existing: a run with the same incident version, investigator (+ version)
 *             and evidence digest was already stored; that run is returned
 * - incident_not_found: the incident is not in this workspace
 */
export type CreateInvestigationRunResult =
  | { outcome: "created" | "existing"; run: InvestigationRunRecord }
  | { outcome: "incident_not_found" };

export const REVIEW_DECISIONS = ["accepted", "rejected"] as const;
export type ReviewDecisionValue = (typeof REVIEW_DECISIONS)[number];

/** A maintainer's decision on one suggested check of an investigation run. Never changed. */
export interface ReviewDecisionRecord {
  id: string;
  workspaceId: string;
  incidentId: string;
  investigationRunId: string;
  /** The suggested check's ID inside the run's report. */
  checkId: string;
  decision: ReviewDecisionValue;
  /** Required for a rejection. */
  note: string | null;
  /** The incident version the decision was made on (always the run's version). */
  incidentVersion: number;
  decidedById: string;
  decidedAt: Date;
}

export type NewReviewDecision = Omit<ReviewDecisionRecord, "decidedAt" | "incidentVersion">;

/**
 * - created:  stored now
 * - existing: the check already has a decision; that decision is returned
 *             unchanged (the caller tells a replay from a conflict)
 * - outdated: the incident changed since the run, so its checks can no longer
 *             be reviewed; `currentIncidentVersion` is the stored version
 * - not_found: the run is not in this workspace and incident
 */
export type RecordReviewDecisionResult =
  | { outcome: "created" | "existing"; decision: ReviewDecisionRecord }
  | { outcome: "outdated"; runIncidentVersion: number; currentIncidentVersion: number }
  | { outcome: "not_found" };

export const AUDIT_ACTIONS = ["investigation.created", "review.accepted", "review.rejected", "review.refused"] as const;
export type AuditAction = (typeof AUDIT_ACTIONS)[number];

/**
 * One entry of an incident's review history. Append-only: written in the same
 * transaction as the run or decision it records (refusals on their own), never
 * changed.
 */
export interface AuditEntryRecord {
  id: string;
  workspaceId: string;
  incidentId: string;
  action: AuditAction;
  actorId: string;
  investigationRunId: string | null;
  checkId: string | null;
  /** Action-specific facts (versions, decision, note, refusal reason); never secrets. */
  details: Record<string, unknown>;
  occurredAt: Date;
}

export type NewAuditEntry = Omit<AuditEntryRecord, "occurredAt">;

export interface AuditCursor {
  occurredAt: string;
  id: string;
}

export interface AuditQuery {
  /** Entries strictly older than this one (newest-first paging). */
  before?: AuditCursor;
  limit: number;
  action?: AuditAction;
  investigationRunId?: string;
}

export type RoleChangeResult = "updated" | "not_member" | "last_owner";
export type RemoveMemberResult = "removed" | "not_member" | "last_owner";

/**
 * Persistence used by the API. Every workspace-owned read and write takes the
 * workspace ID, so a query cannot reach another tenant's rows by record ID alone.
 */
export interface Store {
  findUserByTokenHash(tokenHash: string): Promise<UserRecord | null>;
  findUserByEmail(email: string): Promise<UserRecord | null>;

  createWorkspace(input: { id: string; name: string; ownerId: string }): Promise<WorkspaceRecord>;
  findWorkspace(workspaceId: string): Promise<WorkspaceRecord | null>;
  listWorkspacesForUser(userId: string): Promise<(WorkspaceRecord & { role: WorkspaceRole })[]>;

  findMembership(workspaceId: string, userId: string): Promise<MembershipRecord | null>;
  listMembers(workspaceId: string): Promise<MemberRecord[]>;
  /** Returns null when the user is already a member. */
  addMember(workspaceId: string, userId: string, role: WorkspaceRole): Promise<MembershipRecord | null>;
  /** Refuses to demote the workspace's last owner. */
  changeRole(workspaceId: string, userId: string, role: WorkspaceRole): Promise<RoleChangeResult>;
  /** Refuses to remove the workspace's last owner. */
  removeMember(workspaceId: string, userId: string): Promise<RemoveMemberResult>;

  listRepositories(workspaceId: string): Promise<RepositoryRecord[]>;
  findRepository(workspaceId: string, repositoryId: string): Promise<RepositoryRecord | null>;
  /** Returns null when the workspace already has this owner/name (case-insensitive). */
  createRepository(input: Omit<RepositoryRecord, "createdAt" | "webhookSecretSetAt">): Promise<RepositoryRecord | null>;
  /** Replaces the repository's webhook secret; null when the repository is not in this workspace. */
  setWebhookSecret(workspaceId: string, repositoryId: string, secret: string): Promise<RepositoryRecord | null>;
  /**
   * Looks a connection up by ID alone, for the unauthenticated webhook
   * receiver; the caller must verify the delivery signature before trusting
   * anything else in the request.
   */
  findWebhookTarget(repositoryId: string): Promise<WebhookTarget | null>;
  findRepositoryByName(workspaceId: string, owner: string, name: string): Promise<RepositoryRecord | null>;
  /** Refuses to delete a repository that still has events, webhook deliveries or incidents. */
  deleteRepository(workspaceId: string, repositoryId: string): Promise<DeleteRepositoryResult>;

  createIncident(input: NewIncident): Promise<CreateIncidentResult>;
  findIncident(workspaceId: string, incidentId: string): Promise<IncidentRecord | null>;
  /** Newest first by start time. */
  listIncidents(workspaceId: string, query: IncidentQuery): Promise<IncidentRecord[]>;
  /**
   * Applies `changes` if the stored version is still `expectedVersion`; the
   * read, the lifecycle check and the write happen under one row lock.
   */
  updateIncident(
    workspaceId: string,
    incidentId: string,
    input: { expectedVersion: number; changes: IncidentChanges; now: Date },
  ): Promise<UpdateIncidentResult>;

  /**
   * Stores a run once per (incident, incident version, investigator, version,
   * evidence digest); a repeat returns the stored run, also under concurrency.
   * `audit` is appended in the same transaction, only when a run is stored.
   */
  createInvestigationRun(input: NewInvestigationRun, audit: NewAuditEntry): Promise<CreateInvestigationRunResult>;
  /** Newest first. */
  listInvestigationRuns(workspaceId: string, incidentId: string, limit: number): Promise<InvestigationRunRecord[]>;
  findInvestigationRun(workspaceId: string, incidentId: string, runId: string): Promise<InvestigationRunRecord | null>;

  /**
   * Records the first decision on a check. The incident row is share-locked
   * while the run's incident version is compared, so an incident update cannot
   * slip between the check and the insert; concurrent decisions store one row.
   * `audit` is appended in the same transaction, only when a decision is stored.
   */
  recordReviewDecision(input: NewReviewDecision, audit: NewAuditEntry): Promise<RecordReviewDecisionResult>;
  /** A run's decisions in the order they were made. */
  listReviewDecisions(workspaceId: string, investigationRunId: string): Promise<ReviewDecisionRecord[]>;

  /** Appends an entry on its own (refused review attempts). */
  appendAuditEntry(entry: NewAuditEntry): Promise<AuditEntryRecord>;
  /** An incident's audit entries, newest first. */
  listAuditEntries(workspaceId: string, incidentId: string, query: AuditQuery): Promise<AuditEntryRecord[]>;

  /** Stores a canonical event once; `fingerprint` decides duplicate vs conflict. */
  insertEvent(input: { event: NormalizedEvent; repositoryId: string; fingerprint: string }): Promise<InsertEventResult>;
  /** Events in stable timeline order (see `compareEvents` in the contract). */
  listEvents(workspaceId: string, query: EventQuery): Promise<EventRecord[]>;
  findEvent(workspaceId: string, eventId: string): Promise<EventRecord | null>;

  /** Stores a verified delivery once per (workspace, repository, delivery ID); atomic under concurrent redeliveries. */
  recordDelivery(input: NewDelivery): Promise<RecordDeliveryResult>;
  /** A repository's deliveries, newest first. */
  listDeliveries(workspaceId: string, repositoryId: string, query: DeliveryQuery): Promise<DeliveryRecord[]>;

  /**
   * Claims the oldest pending delivery that is due (skipping ones another
   * worker holds), asks `decide` what it means, and in one transaction stores
   * the event (if any) and the delivery's final status. Returns null when
   * nothing is due. If anything throws, nothing is stored and a
   * `DeliveryProcessingError` names the delivery.
   */
  processNextDelivery(decide: (delivery: PendingDelivery) => DeliveryDecision, now: Date): Promise<DeliveryRecord | null>;
  /**
   * Counts a failed attempt: the delivery stays pending until `retryAfter`, or
   * becomes `failed` once it has had `maxAttempts` attempts since its last requeue.
   */
  recordProcessingError(
    recordId: string,
    input: { note: string; retryAfter: Date; maxAttempts: number; now: Date },
  ): Promise<DeliveryRecord | null>;

  /**
   * Claims up to `limit` due pending messages in creation order (skipping ones
   * another relay holds) and counts the attempt. Also fails messages whose
   * last allowed attempt's claim expired. Returns the claimed messages.
   */
  claimOutboxMessages(input: ClaimOutboxInput): Promise<OutboxMessageRecord[]>;
  /**
   * Records a successful publish. Only the claim that made attempt `attempt`
   * can settle the message; returns null when that claim is no longer current.
   */
  markOutboxPublished(messageId: string, attempt: number, now: Date): Promise<OutboxMessageRecord | null>;
  /** Records a publish error: back to pending until `retryAt`, or failed after `maxAttempts` attempts since the last requeue. */
  recordOutboxFailure(messageId: string, attempt: number, input: OutboxFailureInput): Promise<OutboxMessageRecord | null>;
  /** Messages of a workspace, oldest first (tests and diagnostics). */
  listOutboxMessages(workspaceId: string, query: { status?: OutboxStatus; limit: number }): Promise<OutboxMessageRecord[]>;

  /** A workspace's failed deliveries, oldest first. */
  listFailedDeliveries(workspaceId: string, limit: number): Promise<DeliveryRecord[]>;
  /**
   * Puts a failed delivery back in the queue with a fresh retry budget (row
   * locked, so concurrent requeues count once). Null when the workspace has no
   * such delivery.
   */
  requeueDelivery(workspaceId: string, recordId: string, input: RequeueInput): Promise<RequeueResult<DeliveryRecord> | null>;
  /** Same for a failed outbox message; it is due at once. */
  requeueOutboxMessage(
    workspaceId: string,
    messageId: string,
    input: RequeueInput,
  ): Promise<RequeueResult<OutboxMessageRecord> | null>;
}

/** GitHub owner and repository names are case-insensitive. */
export function repositoryKey(owner: string, name: string): string {
  return `${owner}/${name}`.toLowerCase();
}

/** Stable member order: role (owners first), then email. */
export function compareMembers(a: MemberRecord, b: MemberRecord): number {
  const order = { owner: 0, maintainer: 1, viewer: 2 } as const;
  return order[a.role] - order[b.role] || a.email.localeCompare(b.email);
}
