import { createHash } from "node:crypto";
import type { FastifyInstance, FastifyRequest } from "fastify";
import { z } from "zod";
import { requireMembership } from "../auth/guard.js";
import {
  deliveryConflict,
  HttpError,
  invalidCursor,
  invalidRequest,
  invalidSignature,
  invalidWebhook,
  repositoryMismatch,
  repositoryNotFound,
} from "../errors.js";
import { looksLikeId, newId } from "../ids.js";
import { webhookEventLabel, WEBHOOK_OUTCOMES } from "../obs/metrics.js";
import type { Telemetry } from "../obs/telemetry.js";
import type { Span } from "../obs/trace.js";
import { repositoryKey, type DeliveryCursor, type DeliveryRecord, type JobRecovery, type Store } from "../store/types.js";
import { verifySignature } from "../webhooks/signature.js";

/** GitHub caps webhook payloads at 25 MB; SignalTrail only needs deployment and CI events. */
export const MAX_WEBHOOK_BODY_BYTES = 5 * 1024 * 1024;

const EVENT_NAME = /^[a-z_]{1,64}$/;
const DELIVERY_ID = /^[A-Za-z0-9-]{1,100}$/;

/** Where GitHub sends deliveries for one repository connection. */
export function webhookPath(repositoryId: string): string {
  return `/v1/webhooks/github/${repositoryId}`;
}

type HookParams = { repositoryId: string };
type RepoParams = { workspaceId: string; repositoryId: string };

const ListDeliveriesQuery = z
  .object({
    limit: z.coerce.number().int().min(1).max(100).default(25),
    cursor: z.string().min(1).max(512).optional(),
  })
  .strict();

export const recoveryView = (r: JobRecovery) => ({
  attemptBase: r.attemptBase,
  requeueCount: r.requeueCount,
  requeuedAt: r.requeuedAt?.toISOString() ?? null,
  requeuedById: r.requeuedById,
});

export const deliveryView = (d: DeliveryRecord) => ({
  id: d.id,
  repositoryId: d.repositoryId,
  deliveryId: d.deliveryId,
  event: d.event,
  action: d.action,
  payloadSha256: d.payloadSha256,
  payloadBytes: d.payloadBytes,
  receivedAt: d.receivedAt.toISOString(),
  lastReceivedAt: d.lastReceivedAt.toISOString(),
  receiveCount: d.receiveCount,
  processing: {
    status: d.processing.status,
    attempts: d.processing.attempts,
    processedAt: d.processing.processedAt?.toISOString() ?? null,
    note: d.processing.note,
    eventId: d.processing.eventId,
    retryAfter: d.processing.retryAfter?.toISOString() ?? null,
    recovery: recoveryView(d.processing.recovery),
  },
});

export function encodeDeliveryCursor(d: DeliveryRecord): string {
  return Buffer.from(JSON.stringify([d.receivedAt.toISOString(), d.id])).toString("base64url");
}

/** Returns null for anything that is not a cursor this API issued. */
export function decodeDeliveryCursor(cursor: string): DeliveryCursor | null {
  try {
    const parsed: unknown = JSON.parse(Buffer.from(cursor, "base64url").toString("utf8"));
    if (!Array.isArray(parsed) || parsed.length !== 2 || !parsed.every((p) => typeof p === "string")) return null;
    const [receivedAt, id] = parsed as [string, string];
    if (Number.isNaN(Date.parse(receivedAt)) || new Date(receivedAt).toISOString() !== receivedAt) return null;
    if (!looksLikeId("dlv", id)) return null;
    return { receivedAt, id };
  } catch {
    return null;
  }
}

function header(value: string | string[] | undefined): string | undefined {
  return typeof value === "string" ? value : undefined;
}

/**
 * GitHub webhook receiver. There is no bearer token: the HMAC-SHA256
 * signature over the exact request bytes, under the connection's secret, is
 * the only credential, so it is checked before the body is parsed or any
 * header is trusted.
 */
type WebhookOutcome = (typeof WEBHOOK_OUTCOMES)[number];

/** The metrics outcome for an error the receiver answered with. */
function errorOutcome(error: unknown): WebhookOutcome {
  if (!(error instanceof HttpError)) return "error";
  if (error.code === "delivery_conflict") return "conflict";
  return (WEBHOOK_OUTCOMES as readonly string[]).includes(error.code) ? (error.code as WebhookOutcome) : "error";
}

export function registerWebhookRoutes(app: FastifyInstance, store: Store, telemetry: Telemetry): void {
  const { tracer, metrics } = telemetry;

  /** Checks, then stores, one delivery; `verified` learns the event name once the signature holds. */
  async function receive(
    request: FastifyRequest<{ Params: HookParams; Body: Buffer }>,
    span: Span,
    verified: (event: string) => void,
  ) {
    const { repositoryId } = request.params;
    const target = looksLikeId("repo", repositoryId) ? await store.findWebhookTarget(repositoryId) : null;
    const body = Buffer.isBuffer(request.body) ? request.body : Buffer.alloc(0);
    const signature = header(request.headers["x-hub-signature-256"]);
    if (target === null || target.secret === null || !verifySignature(target.secret, body, signature)) {
      throw invalidSignature();
    }

    const event = header(request.headers["x-github-event"]);
    if (event !== undefined && EVENT_NAME.test(event)) verified(event);
    const deliveryId = header(request.headers["x-github-delivery"]);
    if (event === undefined || !EVENT_NAME.test(event)) {
      throw invalidWebhook("The X-GitHub-Event header is missing or malformed.");
    }
    if (deliveryId === undefined || !DELIVERY_ID.test(deliveryId)) {
      throw invalidWebhook("The X-GitHub-Delivery header is missing or malformed.");
    }

    let payload: unknown;
    try {
      payload = JSON.parse(body.toString("utf8"));
    } catch {
      throw invalidWebhook("The payload is not valid JSON.");
    }
    if (typeof payload !== "object" || payload === null || Array.isArray(payload)) {
      throw invalidWebhook("The payload must be a JSON object.");
    }

    // A correctly signed delivery for another repository means the secret was
    // reused across hooks; refuse it rather than file events under the wrong repository.
    const fullName = (payload as { repository?: { full_name?: unknown } }).repository?.full_name;
    const { repository } = target;
    if (typeof fullName !== "string" || fullName.toLowerCase() !== repositoryKey(repository.owner, repository.name)) {
      throw repositoryMismatch();
    }

    const data = { repositoryId: repository.id, event, deliveryId };
    // ping only confirms the hook is set up; there is nothing to normalize.
    if (event === "ping") return { body: { data: { ...data, status: "pong" } }, outcome: "pong" as const };

    const action = (payload as { action?: unknown }).action;
    const result = await store.recordDelivery({
      id: newId("dlv"),
      workspaceId: repository.workspaceId,
      repositoryId: repository.id,
      deliveryId,
      event,
      action: typeof action === "string" && action.length >= 1 && action.length <= 100 ? action : null,
      payload: body,
      payloadSha256: createHash("sha256").update(body).digest("hex"),
    });
    const { delivery } = result;
    request.log.info(
      { repositoryId: repository.id, workspaceId: repository.workspaceId, event, deliveryId, outcome: result.outcome, recordId: delivery.id },
      "webhook delivery recorded",
    );
    if (result.outcome === "conflict") throw deliveryConflict(delivery.id);
    metrics.webhookBytes.inc({}, body.length);
    span.setAttributes({ "repository.id": repository.id, "webhook.record_id": delivery.id });

    // GitHub only needs a 2xx; 202 marks a new delivery, 200 a redelivery that changed nothing.
    const status = result.outcome === "created" ? ("accepted" as const) : ("duplicate" as const);
    return { body: { data: { ...data, status, recordId: delivery.id, receiveCount: delivery.receiveCount } }, outcome: status };
  }

  void app.register(async (scope) => {
    // Keep the raw bytes in this scope only: the signature covers them exactly,
    // and re-serialized JSON would not match.
    scope.removeAllContentTypeParsers();
    scope.addContentTypeParser("application/json", { parseAs: "buffer" }, (_request, body, done) => done(null, body));

    scope.post<{ Params: HookParams; Body: Buffer }>(
      "/v1/webhooks/github/:repositoryId",
      { bodyLimit: MAX_WEBHOOK_BODY_BYTES },
      async (request, reply) => {
        // Only a verified signature makes the event header trustworthy enough to label metrics with.
        let event: string | undefined;
        const span = tracer.startSpan("webhook.receive", request.span);
        try {
          const { body, outcome } = await receive(request, span, (verifiedEvent) => {
            event = verifiedEvent;
          });
          metrics.webhookDeliveries.inc({ event: webhookEventLabel(event), outcome });
          span.setAttributes({ "webhook.outcome": outcome });
          reply.code(outcome === "accepted" ? 202 : 200);
          return body;
        } catch (error) {
          const outcome = errorOutcome(error);
          metrics.webhookDeliveries.inc({ event: webhookEventLabel(event), outcome });
          span.setAttributes({ "webhook.outcome": outcome });
          if (outcome === "error") span.fail(error);
          throw error;
        } finally {
          if (event !== undefined) span.setAttributes({ "webhook.event": webhookEventLabel(event) });
          span.end();
        }
      },
    );
  });

  // What arrived for a repository, newest first, without payloads.
  app.get<{ Params: RepoParams }>(
    "/v1/workspaces/:workspaceId/repositories/:repositoryId/webhook-deliveries",
    async (request) => {
      const { workspaceId, repositoryId } = request.params;
      await requireMembership(request, store, workspaceId, "viewer");
      const repository = looksLikeId("repo", repositoryId) ? await store.findRepository(workspaceId, repositoryId) : null;
      if (repository === null) throw repositoryNotFound();

      const parsed = ListDeliveriesQuery.safeParse(request.query ?? {});
      if (!parsed.success) {
        throw invalidRequest(parsed.error.issues.map((i) => ({ path: i.path.join("."), message: i.message })));
      }
      const { cursor, limit } = parsed.data;
      const before = cursor === undefined ? undefined : decodeDeliveryCursor(cursor);
      if (before === null) throw invalidCursor();

      const page = await store.listDeliveries(workspaceId, repositoryId, {
        ...(before === undefined ? {} : { before }),
        limit: limit + 1,
      });
      const items = page.slice(0, limit);
      const last = items.at(-1);
      return {
        data: items.map(deliveryView),
        nextCursor: page.length > limit && last !== undefined ? encodeDeliveryCursor(last) : null,
      };
    },
  );
}
