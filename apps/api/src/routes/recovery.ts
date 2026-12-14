import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { requireMembership } from "../auth/guard.js";
import { deliveryNotFound, invalidRequest, jobNotFailed, outboxMessageNotFound, requeueLimitReached } from "../errors.js";
import { looksLikeId } from "../ids.js";
import {
  MAX_REQUEUES,
  type OutboxMessageRecord,
  type RequeueResult,
  type Store,
} from "../store/types.js";
import { deliveryView, recoveryView } from "./webhooks.js";

export const outboxView = (m: OutboxMessageRecord) => ({
  id: m.id,
  topic: m.topic,
  subjectId: m.subjectId,
  status: m.status,
  attempts: m.attempts,
  createdAt: m.createdAt.toISOString(),
  availableAt: m.availableAt.toISOString(),
  publishedAt: m.publishedAt?.toISOString() ?? null,
  lastError: m.lastError,
  recovery: recoveryView(m.recovery),
});

const FailedJobsQuery = z
  .object({ limit: z.coerce.number().int().min(1).max(100).default(50) })
  .strict();

type WsParams = { workspaceId: string };

function settle<T>(result: RequeueResult<T>, status: (job: T) => string, count: (job: T) => number): T {
  if (result.outcome === "not_failed") throw jobNotFailed(status(result.job));
  if (result.outcome === "limit_reached") throw requeueLimitReached(count(result.job), MAX_REQUEUES);
  return result.job;
}

/**
 * Failed-job recovery: what failed in a workspace (webhook deliveries that
 * could not be normalized, outbox messages that ran out of publish attempts),
 * and requeueing one once its cause is fixed. A requeue gives the job a fresh
 * retry budget; the worker then handles it like any pending job, so a
 * delivery whose event already exists settles as a duplicate and consumers
 * dedupe republished messages by ID.
 */
export function registerRecoveryRoutes(app: FastifyInstance, store: Store): void {
  app.get<{ Params: WsParams }>("/v1/workspaces/:workspaceId/failed-jobs", async (request) => {
    const { workspaceId } = request.params;
    await requireMembership(request, store, workspaceId, "viewer");
    const parsed = FailedJobsQuery.safeParse(request.query ?? {});
    if (!parsed.success) {
      throw invalidRequest(parsed.error.issues.map((i) => ({ path: i.path.join("."), message: i.message })));
    }
    const { limit } = parsed.data;
    // One extra row per kind tells whether the list is cut.
    const [deliveries, messages] = await Promise.all([
      store.listFailedDeliveries(workspaceId, limit + 1),
      store.listOutboxMessages(workspaceId, { status: "failed", limit: limit + 1 }),
    ]);
    return {
      data: {
        deliveries: deliveries.slice(0, limit).map(deliveryView),
        outboxMessages: messages.slice(0, limit).map(outboxView),
      },
      truncated: { deliveries: deliveries.length > limit, outboxMessages: messages.length > limit },
      maxRequeues: MAX_REQUEUES,
    };
  });

  app.post<{ Params: WsParams & { recordId: string } }>(
    "/v1/workspaces/:workspaceId/webhook-deliveries/:recordId/requeue",
    async (request) => {
      const { workspaceId, recordId } = request.params;
      const { user } = await requireMembership(request, store, workspaceId, "maintainer");
      const result = looksLikeId("dlv", recordId)
        ? await store.requeueDelivery(workspaceId, recordId, { userId: user.id, now: new Date() })
        : null;
      if (result === null) throw deliveryNotFound();
      const delivery = settle(
        result,
        (d) => d.processing.status,
        (d) => d.processing.recovery.requeueCount,
      );
      request.log.info({ recordId, requeueCount: delivery.processing.recovery.requeueCount }, "webhook delivery requeued");
      return { data: { delivery: deliveryView(delivery) } };
    },
  );

  app.post<{ Params: WsParams & { messageId: string } }>(
    "/v1/workspaces/:workspaceId/outbox-messages/:messageId/requeue",
    async (request) => {
      const { workspaceId, messageId } = request.params;
      const { user } = await requireMembership(request, store, workspaceId, "maintainer");
      const result = looksLikeId("obx", messageId)
        ? await store.requeueOutboxMessage(workspaceId, messageId, { userId: user.id, now: new Date() })
        : null;
      if (result === null) throw outboxMessageNotFound();
      const message = settle(
        result,
        (m) => m.status,
        (m) => m.recovery.requeueCount,
      );
      request.log.info({ messageId, requeueCount: message.recovery.requeueCount }, "outbox message requeued");
      return { data: { outboxMessage: outboxView(message) } };
    },
  );
}
