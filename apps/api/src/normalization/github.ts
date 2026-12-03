import { NormalizedEventSchema, type NormalizedEvent } from "@signaltrail/contracts";
import { z } from "zod";

/** The stored delivery fields the normalizer reads. */
export interface DeliveryInput {
  /** SignalTrail's delivery record ID (`dlv_…`); becomes the event's provenance. */
  id: string;
  workspaceId: string;
  event: string;
  receivedAt: Date;
  payload: Buffer;
}

/**
 * - event:   the delivery describes one contract event
 * - ignored: a valid delivery SignalTrail does not record (another action or event type)
 * - failed:  the payload is not what GitHub sends for this event; retrying will not help
 */
export type NormalizationResult =
  | { outcome: "event"; event: NormalizedEvent }
  | { outcome: "ignored"; note: string }
  | { outcome: "failed"; note: string };

/** Event types the normalizer understands; every other type is stored but ignored. */
export const NORMALIZED_GITHUB_EVENTS = ["pull_request", "check_run", "deployment_status"] as const;

const githubId = z.number().int().positive().max(Number.MAX_SAFE_INTEGER);
const timestamp = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}:\d{2})$/, "must be an ISO-8601 timestamp")
  .transform((value) => new Date(value).toISOString());
const sha = z.string().regex(/^[0-9a-f]{40}$/, "must be a full lowercase commit SHA");

const repository = z.object({ name: z.string(), owner: z.object({ login: z.string() }) });

const PullRequestPayload = z.object({
  action: z.string(),
  repository,
  pull_request: z.object({
    id: githubId,
    number: z.number().int().positive(),
    title: z.string(),
    merged: z.boolean().nullable().optional(),
    merged_at: timestamp.nullable(),
    merge_commit_sha: sha.nullable(),
    user: z.object({ login: z.string() }),
    base: z.object({ ref: z.string() }),
  }),
});

const CheckRunPayload = z.object({
  action: z.string(),
  repository,
  check_run: z.object({
    id: githubId,
    name: z.string(),
    head_sha: sha,
    conclusion: z.string().nullable(),
    completed_at: timestamp.nullable(),
    html_url: z.string().nullable().optional(),
  }),
});

const DeploymentStatusPayload = z.object({
  action: z.string(),
  repository,
  deployment_status: z.object({
    id: githubId,
    state: z.string(),
    environment: z.string().optional(),
    created_at: timestamp,
  }),
  deployment: z.object({ id: githubId, sha, environment: z.string() }),
});

const CHECK_CONCLUSIONS = ["success", "failure", "cancelled", "skipped", "timed_out", "neutral"] as const;
const DEPLOYMENT_STATES = ["queued", "in_progress", "success", "failure", "error", "inactive"] as const;

function isOneOf<T extends string>(values: readonly T[], value: string): value is T {
  return (values as readonly string[]).includes(value);
}

function isHttpUrl(value: string): boolean {
  try {
    const url = new URL(value);
    return url.protocol === "https:" || url.protocol === "http:";
  } catch {
    return false;
  }
}

function describeIssues(error: z.ZodError): string {
  return error.issues
    .slice(0, 3)
    .map((issue) => `${issue.path.join(".") || "(payload)"}: ${issue.message}`)
    .join("; ");
}

/** An event before the workspace and provenance are added; the contract checks the whole. */
interface Draft {
  id: string;
  sourceId: string;
  kind: NormalizedEvent["kind"];
  occurredAt: string;
  repository: { owner: string; name: string };
  commitSha: string | null;
  data: Record<string, unknown>;
}

/**
 * Turns one stored GitHub delivery into at most one normalized event. Pure:
 * the same delivery always gives the same result, and event IDs come from
 * GitHub's own object IDs, so two deliveries about the same object map to the
 * same event.
 */
export function normalizeGithubDelivery(delivery: DeliveryInput): NormalizationResult {
  if (!isOneOf(NORMALIZED_GITHUB_EVENTS, delivery.event)) {
    return { outcome: "ignored", note: `${delivery.event} events are not part of the timeline` };
  }

  let payload: unknown;
  try {
    payload = JSON.parse(delivery.payload.toString("utf8"));
  } catch {
    return { outcome: "failed", note: "payload is not valid JSON" };
  }

  const draft = draftFor(delivery.event, payload);
  if (draft.outcome !== "draft") return draft;

  const parsed = NormalizedEventSchema.safeParse({
    ...draft.event,
    workspaceId: delivery.workspaceId,
    source: "github",
    provenance: { deliveryId: delivery.id, receivedAt: delivery.receivedAt.toISOString() },
  });
  if (!parsed.success) {
    return { outcome: "failed", note: `does not fit the event contract: ${describeIssues(parsed.error)}` };
  }
  return { outcome: "event", event: parsed.data };
}

type DraftResult = { outcome: "draft"; event: Draft } | Exclude<NormalizationResult, { outcome: "event" }>;

function draftFor(event: (typeof NORMALIZED_GITHUB_EVENTS)[number], payload: unknown): DraftResult {
  switch (event) {
    case "pull_request":
      return pullRequest(payload);
    case "check_run":
      return checkRun(payload);
    case "deployment_status":
      return deploymentStatus(payload);
  }
}

function malformed(event: string, error: z.ZodError): DraftResult {
  return { outcome: "failed", note: `malformed ${event} payload: ${describeIssues(error)}` };
}

function repo(r: z.infer<typeof repository>) {
  return { owner: r.owner.login, name: r.name };
}

function pullRequest(payload: unknown): DraftResult {
  const parsed = PullRequestPayload.safeParse(payload);
  if (!parsed.success) return malformed("pull_request", parsed.error);
  const { action, pull_request: pr } = parsed.data;
  if (action !== "closed") return { outcome: "ignored", note: `pull_request action "${action}" is not recorded` };
  if (pr.merged !== true || pr.merged_at === null) {
    return { outcome: "ignored", note: "pull request was closed without merging" };
  }
  if (pr.merge_commit_sha === null) return { outcome: "failed", note: "merged pull request has no merge_commit_sha" };
  return {
    outcome: "draft",
    event: {
      id: `evt_gh_pr_${pr.id}`,
      sourceId: `pull_request:${pr.id}`,
      kind: "pull_request.merged",
      occurredAt: pr.merged_at,
      repository: repo(parsed.data.repository),
      commitSha: pr.merge_commit_sha,
      data: { number: pr.number, title: pr.title, author: pr.user.login, baseBranch: pr.base.ref },
    },
  };
}

function checkRun(payload: unknown): DraftResult {
  const parsed = CheckRunPayload.safeParse(payload);
  if (!parsed.success) return malformed("check_run", parsed.error);
  const { action, check_run: run } = parsed.data;
  if (action !== "completed") return { outcome: "ignored", note: `check_run action "${action}" is not recorded` };
  if (run.conclusion === null || run.completed_at === null) {
    return { outcome: "failed", note: "completed check run has no conclusion or completed_at" };
  }
  if (!isOneOf(CHECK_CONCLUSIONS, run.conclusion)) {
    return { outcome: "ignored", note: `check_run conclusion "${run.conclusion}" is not recorded` };
  }
  const url = run.html_url ?? undefined;
  return {
    outcome: "draft",
    event: {
      id: `evt_gh_check_${run.id}`,
      sourceId: `check_run:${run.id}`,
      kind: "check_run.completed",
      occurredAt: run.completed_at,
      repository: repo(parsed.data.repository),
      commitSha: run.head_sha,
      data: {
        name: run.name,
        conclusion: run.conclusion,
        ...(url !== undefined && isHttpUrl(url) ? { url } : {}),
      },
    },
  };
}

function deploymentStatus(payload: unknown): DraftResult {
  const parsed = DeploymentStatusPayload.safeParse(payload);
  if (!parsed.success) return malformed("deployment_status", parsed.error);
  const { action, deployment_status: status, deployment } = parsed.data;
  if (action !== "created") {
    return { outcome: "ignored", note: `deployment_status action "${action}" is not recorded` };
  }
  if (!isOneOf(DEPLOYMENT_STATES, status.state)) {
    return { outcome: "ignored", note: `deployment state "${status.state}" is not recorded` };
  }
  return {
    outcome: "draft",
    event: {
      id: `evt_gh_deploy_status_${status.id}`,
      sourceId: `deployment_status:${status.id}`,
      kind: "deployment.status",
      occurredAt: status.created_at,
      repository: repo(parsed.data.repository),
      commitSha: deployment.sha,
      data: {
        deploymentId: String(deployment.id),
        environment: status.environment ?? deployment.environment,
        state: status.state,
      },
    },
  };
}
