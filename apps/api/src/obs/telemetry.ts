import { timingSafeEqual, createHash } from "node:crypto";
import { createServer, type Server } from "node:http";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { Metrics, methodLabel, statusClass } from "./metrics.js";
import { formatTraceparent, parseTraceparent, type Span, Tracer } from "./trace.js";

declare module "fastify" {
  interface FastifyRequest {
    /** The request's server span; route handlers add attributes or start child spans from it. */
    span: Span;
  }
}

export interface Telemetry {
  tracer: Tracer;
  metrics: Metrics;
  /** Bearer token for GET /metrics; without one the endpoint is not served. */
  metricsToken?: string;
}

export function createTelemetry(options: Partial<Telemetry> = {}): Telemetry {
  return {
    tracer: options.tracer ?? new Tracer(),
    metrics: options.metrics ?? new Metrics(),
    ...(options.metricsToken === undefined || options.metricsToken === "" ? {} : { metricsToken: options.metricsToken }),
  };
}

const MIN_METRICS_TOKEN = 16;

/** Reads METRICS_TOKEN; refuses short tokens rather than exposing metrics behind a guessable one. */
export function metricsTokenFromEnv(value: string | undefined): string | undefined {
  if (value === undefined || value === "") return undefined;
  if (value.length < MIN_METRICS_TOKEN) throw new Error(`METRICS_TOKEN must be at least ${MIN_METRICS_TOKEN} characters`);
  return value;
}

/** Constant-time check of an `Authorization: Bearer …` header against the metrics token. */
export function metricsAuthorized(token: string, header: string | string[] | undefined): boolean {
  if (typeof header !== "string" || !header.startsWith("Bearer ")) return false;
  const digest = (value: string) => createHash("sha256").update(value).digest();
  return timingSafeEqual(digest(header.slice("Bearer ".length)), digest(token));
}

const PROMETHEUS_TYPE = "text/plain; version=0.0.4; charset=utf-8";

/**
 * Request spans and duration metrics for every route, plus GET /metrics.
 * Register before the routes so their patterns become the allowed `route`
 * label values. An incoming `traceparent` is joined when well-formed; the
 * response carries the server span in `traceresponse`, and the request
 * logger gets `traceId`/`spanId`.
 */
export function registerTelemetry(app: FastifyInstance, telemetry: Telemetry): void {
  const { tracer, metrics } = telemetry;

  app.addHook("onRoute", (route) => {
    metrics.allowRoutes([route.url]);
  });

  app.decorateRequest("span", null as unknown as Span);

  app.addHook("onRequest", async (request, reply) => {
    const parent = parseTraceparent(request.headers.traceparent);
    const span = tracer.startSpan("http.request", parent, { "http.method": request.method });
    request.span = span;
    // Fastify logs "request completed" through reply.log, so both get the IDs.
    request.log = request.log.child({ traceId: span.context.traceId, spanId: span.context.spanId });
    reply.log = request.log;
    reply.header("traceresponse", formatTraceparent(span.context));
  });

  app.addHook("onResponse", async (request: FastifyRequest, reply: FastifyReply) => {
    const route = request.routeOptions.url ?? "unmatched";
    const status = reply.statusCode;
    const span = request.span;
    span.setAttributes({ "http.route": route, "http.status_code": status });
    if (status >= 500) span.fail();
    span.end();
    metrics.httpRequests.observe(
      { method: methodLabel(request.method), route, status: statusClass(status) },
      reply.elapsedTime / 1000,
    );
  });

  app.get("/metrics", async (request, reply) => {
    const token = telemetry.metricsToken;
    if (token === undefined) {
      return reply.code(404).send({ error: { code: "not_found", message: "Route not found." } });
    }
    if (!metricsAuthorized(token, request.headers.authorization)) {
      return reply.code(401).send({ error: { code: "unauthorized", message: "A valid metrics token is required." } });
    }
    return reply.header("content-type", PROMETHEUS_TYPE).header("cache-control", "no-store").send(metrics.render());
  });
}

/**
 * A bare HTTP server answering GET /metrics for processes without an API
 * (the worker). Same bearer token rule as the API.
 */
export function serveMetrics(telemetry: Telemetry & { metricsToken: string }, port: number, host: string): Promise<Server> {
  const server = createServer((request, response) => {
    if (request.method !== "GET" || request.url !== "/metrics") {
      response.writeHead(404, { "content-type": "application/json" }).end('{"error":{"code":"not_found"}}');
      return;
    }
    if (!metricsAuthorized(telemetry.metricsToken, request.headers.authorization)) {
      response.writeHead(401, { "content-type": "application/json" }).end('{"error":{"code":"unauthorized"}}');
      return;
    }
    response.writeHead(200, { "content-type": PROMETHEUS_TYPE, "cache-control": "no-store" }).end(telemetry.metrics.render());
  });
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, host, () => resolve(server));
  });
}
