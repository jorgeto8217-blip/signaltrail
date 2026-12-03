import type { FastifyInstance } from "fastify";
import { invalidSignature, invalidWebhook, repositoryMismatch } from "../errors.js";
import { looksLikeId } from "../ids.js";
import { repositoryKey, type Store } from "../store/types.js";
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

function header(value: string | string[] | undefined): string | undefined {
  return typeof value === "string" ? value : undefined;
}

/**
 * GitHub webhook receiver. There is no bearer token: the HMAC-SHA256
 * signature over the exact request bytes, under the connection's secret, is
 * the only credential, so it is checked before the body is parsed or any
 * header is trusted.
 */
export function registerWebhookRoutes(app: FastifyInstance, store: Store): void {
  void app.register(async (scope) => {
    // Keep the raw bytes in this scope only: the signature covers them exactly,
    // and re-serialized JSON would not match.
    scope.removeAllContentTypeParsers();
    scope.addContentTypeParser("application/json", { parseAs: "buffer" }, (_request, body, done) => done(null, body));

    scope.post<{ Params: HookParams; Body: Buffer }>(
      "/v1/webhooks/github/:repositoryId",
      { bodyLimit: MAX_WEBHOOK_BODY_BYTES },
      async (request, reply) => {
        const { repositoryId } = request.params;
        const target = looksLikeId("repo", repositoryId) ? await store.findWebhookTarget(repositoryId) : null;
        const body = Buffer.isBuffer(request.body) ? request.body : Buffer.alloc(0);
        const signature = header(request.headers["x-hub-signature-256"]);
        if (target === null || target.secret === null || !verifySignature(target.secret, body, signature)) {
          throw invalidSignature();
        }

        const event = header(request.headers["x-github-event"]);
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

        request.log.info(
          { repositoryId: repository.id, workspaceId: repository.workspaceId, event, deliveryId },
          "webhook delivery verified",
        );
        const data = { repositoryId: repository.id, event, deliveryId };
        if (event === "ping") return { data: { ...data, status: "pong" } };
        reply.code(202);
        return { data: { ...data, status: "verified" } };
      },
    );
  });
}
