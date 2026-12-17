import Fastify, { type FastifyError } from "fastify";
import { HttpError } from "./errors.js";
import { registerEventRoutes } from "./routes/events.js";
import { registerIncidentRoutes } from "./routes/incidents.js";
import { registerInvestigationRoutes } from "./routes/investigations.js";
import { registerRecoveryRoutes } from "./routes/recovery.js";
import { registerRepositoryRoutes } from "./routes/repositories.js";
import { registerWebhookRoutes } from "./routes/webhooks.js";
import { registerWorkspaceRoutes } from "./routes/workspaces.js";
import type { Investigator } from "./investigator/mock.js";
import { createTelemetry, registerTelemetry, type Telemetry } from "./obs/telemetry.js";
import type { Store } from "./store/types.js";

export interface ServerOptions {
  logger?: boolean;
  store: Store;
  /** Investigators by request name; the deterministic mock by default. */
  investigators?: Record<"mock", Investigator>;
  /** Tracer, metrics and the /metrics token; spans are dropped and /metrics is off by default. */
  telemetry?: Telemetry;
}

export interface RouteEntry {
  method: string;
  url: string;
}

const inventories = new WeakMap<object, RouteEntry[]>();

/**
 * Every route the server registered (HEAD routes Fastify adds for GETs left
 * out), so tests can check that each one is covered by an access rule.
 */
export function routeInventory(app: object): RouteEntry[] {
  return [...(inventories.get(app) ?? [])];
}

export function buildServer(options: ServerOptions) {
  const app = Fastify({ logger: options.logger ?? true, bodyLimit: 64 * 1024 });
  const routes: RouteEntry[] = [];
  inventories.set(app, routes);
  app.addHook("onRoute", (route) => {
    for (const method of [route.method].flat()) {
      if (method !== "HEAD") routes.push({ method, url: route.url });
    }
  });
  const telemetry = options.telemetry ?? createTelemetry();
  registerTelemetry(app, telemetry);

  app.setErrorHandler((error: FastifyError | HttpError, request, reply) => {
    if (error instanceof HttpError) {
      const body: Record<string, unknown> = { code: error.code, message: error.message };
      if (error.details !== undefined) body.details = error.details;
      return reply.code(error.statusCode).send({ error: body });
    }
    // Fastify's own client errors (malformed JSON, unsupported media type, body too large).
    const status = error.statusCode ?? 500;
    if (status >= 400 && status < 500) {
      return reply.code(status).send({ error: { code: "bad_request", message: error.message } });
    }
    request.log.error({ err: error }, "unhandled error");
    return reply.code(500).send({ error: { code: "internal", message: "Something went wrong." } });
  });

  app.setNotFoundHandler((_request, reply) =>
    reply.code(404).send({ error: { code: "not_found", message: "Route not found." } }),
  );

  app.get("/health", async () => ({ status: "ok", service: "signaltrail-api" }));
  registerWorkspaceRoutes(app, options.store);
  registerRepositoryRoutes(app, options.store);
  registerEventRoutes(app, options.store, telemetry);
  registerIncidentRoutes(app, options.store);
  registerInvestigationRoutes(app, options.store, options.investigators);
  registerWebhookRoutes(app, options.store, telemetry);
  registerRecoveryRoutes(app, options.store);

  return app;
}
