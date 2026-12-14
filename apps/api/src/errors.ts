/** An error that maps directly to an HTTP response with a stable error code. */
export class HttpError extends Error {
  constructor(
    readonly statusCode: number,
    readonly code: string,
    message: string,
    /** Extra machine-readable context, sent as `error.details`. */
    readonly details?: unknown,
  ) {
    super(message);
    this.name = "HttpError";
  }
}

export const unauthorized = () => new HttpError(401, "unauthorized", "A valid API token is required.");

/**
 * Non-members get the same answer as for a workspace that does not exist, so
 * workspace IDs cannot be probed from another tenant.
 */
export const workspaceNotFound = () => new HttpError(404, "workspace_not_found", "Workspace not found.");

export const forbidden = (required: string) =>
  new HttpError(403, "forbidden", `This action requires the ${required} role.`);

export const invalidRequest = (issues: unknown) =>
  new HttpError(400, "invalid_request", "The request is invalid.", { issues });

export const userNotFound = () => new HttpError(404, "user_not_found", "No user with that email.");

export const memberNotFound = () => new HttpError(404, "member_not_found", "Member not found.");

export const alreadyMember = () =>
  new HttpError(409, "already_member", "That user is already a member of this workspace.");

export const lastOwner = () =>
  new HttpError(409, "last_owner", "A workspace must keep at least one owner.");

export const repositoryNotFound = () => new HttpError(404, "repository_not_found", "Repository not found.");

export const repositoryExists = () =>
  new HttpError(409, "repository_exists", "This repository is already connected to the workspace.");

export const repositoryHasEvents = () =>
  new HttpError(
    409,
    "repository_has_events",
    "This repository has stored events, webhook deliveries or incidents; they are evidence and are kept, so it cannot be disconnected.",
  );

export const eventNotFound = () => new HttpError(404, "event_not_found", "Event not found.");

export const invalidEvents = (issues: unknown) =>
  new HttpError(422, "invalid_events", "Some events cannot be stored in this workspace.", { issues });

export const invalidCursor = () => new HttpError(400, "invalid_cursor", "The cursor is not valid.");

/**
 * Unknown repository, webhooks not configured, missing or wrong signature: all
 * get this one answer, so the receiver reveals nothing to an unsigned caller.
 */
export const invalidSignature = () =>
  new HttpError(401, "invalid_signature", "The webhook signature is missing or does not match.");

export const invalidWebhook = (message: string) => new HttpError(400, "invalid_webhook", message);

export const repositoryMismatch = () =>
  new HttpError(
    422,
    "repository_mismatch",
    "The payload is for a different repository than the one this webhook URL belongs to.",
  );

export const deliveryConflict = (recordId: string) =>
  new HttpError(
    409,
    "delivery_conflict",
    "This delivery ID was already received with a different event or payload; the first one is kept.",
    { recordId },
  );

export const incidentNotFound = () => new HttpError(404, "incident_not_found", "Incident not found.");

export const invalidIncident = (issues: unknown) =>
  new HttpError(422, "invalid_incident", "The incident refers to data this workspace does not have.", { issues });

/** `details.current` is the stored incident, so the client can show what changed. */
export const staleVersion = (current: unknown) =>
  new HttpError(409, "stale_version", "The incident changed since you read it; reload and try again.", { current });

export const invalidTransition = (from: string, to: string, allowed: readonly string[]) =>
  new HttpError(409, "invalid_transition", `An incident cannot move from ${from} to ${to}.`, { from, to, allowed });

export const investigationNotFound = () =>
  new HttpError(404, "investigation_not_found", "Investigation run not found.");

/**
 * The investigator returned a report that failed citation validation (an
 * unknown evidence ID, a missing citation, a malformed report). Nothing is
 * stored; `details.issues` says what was wrong.
 */
export const invalidInvestigationReport = (details: {
  investigator: { name: string; version: number };
  issues: unknown;
  issuesOmitted: number;
}) =>
  new HttpError(
    502,
    "invalid_investigation_report",
    "The investigator returned a report that cites evidence outside this investigation or is malformed; it was not stored.",
    details,
  );

export const checkNotFound = () =>
  new HttpError(404, "check_not_found", "This investigation run has no suggested check with that ID.");

/** The incident changed after the run; its checks must be reviewed on a new run. */
export const investigationOutdated = (details: { runIncidentVersion: number; currentIncidentVersion: number }) =>
  new HttpError(
    409,
    "investigation_outdated",
    "The incident changed after this investigation ran; start a new investigation to review its checks.",
    details,
  );

/** `details.current` is the decision already recorded; decisions are final. */
export const checkAlreadyReviewed = (current: unknown) =>
  new HttpError(409, "check_already_reviewed", "This check already has a different decision; decisions are final.", {
    current,
  });

export const deliveryNotFound = () => new HttpError(404, "delivery_not_found", "Webhook delivery not found.");

export const outboxMessageNotFound = () => new HttpError(404, "outbox_message_not_found", "Outbox message not found.");

export const jobNotFailed = (status: string) =>
  new HttpError(409, "job_not_failed", "Only a failed job can be requeued; this one is not failed.", { status });

export const requeueLimitReached = (requeueCount: number, max: number) =>
  new HttpError(
    409,
    "requeue_limit_reached",
    "This job was requeued as often as allowed; it stays failed.",
    { requeueCount, max },
  );
