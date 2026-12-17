import type { Server } from "node:http";
import { PrismaClient } from "@prisma/client";
import { drainDeliveries, runWorker } from "./normalization/processor.js";
import { drainOutbox, HttpPublisher, LogPublisher, type OutboxPublisher, type RelayOptions } from "./outbox/relay.js";
import { createTelemetry, metricsTokenFromEnv, serveMetrics } from "./obs/telemetry.js";
import { spanSinkFromEnv, Tracer } from "./obs/trace.js";
import { PrismaStore } from "./store/prisma.js";

/**
 * Worker: turns stored webhook deliveries into timeline events, then relays
 * the outbox (one message per newly recorded event) to OUTBOX_PUBLISH_URL, or
 * to stdout as JSON lines when it is not set. `--once` settles every due
 * delivery and message and exits (for scripts and CI); otherwise it polls
 * every WORKER_IDLE_MS (default 1000) until SIGINT/SIGTERM.
 *
 * TRACE_EXPORT=log writes spans as JSON lines. With WORKER_METRICS_PORT and
 * METRICS_TOKEN set, the polling worker serves GET /metrics on
 * WORKER_METRICS_HOST (default 127.0.0.1).
 */
const db = new PrismaClient();
const store = new PrismaStore(db);
const log = (message: string, fields: object = {}) =>
  console.log(JSON.stringify({ time: new Date().toISOString(), msg: message, ...fields }));

function positiveInt(name: string, fallback: number): number {
  const raw = process.env[name];
  if (raw === undefined || raw === "") return fallback;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 1) throw new Error(`${name} must be a positive integer`);
  return value;
}

function outboxPublisher(): OutboxPublisher {
  const url = process.env.OUTBOX_PUBLISH_URL;
  if (url === undefined || url === "") return new LogPublisher();
  const token = process.env.OUTBOX_PUBLISH_TOKEN;
  return new HttpPublisher(url, {
    timeoutMs: positiveInt("OUTBOX_PUBLISH_TIMEOUT_MS", 10_000),
    ...(token === undefined || token === "" ? {} : { token }),
  });
}

const metricsToken = metricsTokenFromEnv(process.env.METRICS_TOKEN);
const telemetry = createTelemetry({
  tracer: new Tracer({ sink: spanSinkFromEnv(process.env.TRACE_EXPORT) }),
  ...(metricsToken === undefined ? {} : { metricsToken }),
});

async function startMetricsServer(): Promise<Server | null> {
  const raw = process.env.WORKER_METRICS_PORT;
  if (raw === undefined || raw === "") return null;
  if (metricsToken === undefined) throw new Error("WORKER_METRICS_PORT needs METRICS_TOKEN");
  const port = positiveInt("WORKER_METRICS_PORT", 0);
  const host = process.env.WORKER_METRICS_HOST || "127.0.0.1";
  const server = await serveMetrics({ ...telemetry, metricsToken }, port, host);
  log("metrics listening", { host, port });
  return server;
}

async function main(): Promise<void> {
  const publisher = outboxPublisher();
  const relay: RelayOptions = {
    maxAttempts: positiveInt("OUTBOX_MAX_ATTEMPTS", 8),
    leaseMs: positiveInt("OUTBOX_LEASE_MS", 60_000),
    telemetry,
  };
  if (process.argv.includes("--once")) {
    log("drained webhook deliveries", await drainDeliveries(store, { telemetry }));
    log("relayed outbox messages", { publisher: publisher.name, ...(await drainOutbox(store, publisher, relay)) });
    return;
  }
  const metricsServer = await startMetricsServer();
  const controller = new AbortController();
  for (const signal of ["SIGINT", "SIGTERM"] as const) process.once(signal, () => controller.abort());
  const idleMs = Number(process.env.WORKER_IDLE_MS ?? 1000);
  log("worker started", { idleMs, outboxPublisher: publisher.name, outboxMaxAttempts: relay.maxAttempts });
  await runWorker(store, {
    telemetry,
    signal: controller.signal,
    idleMs: Number.isFinite(idleMs) && idleMs > 0 ? idleMs : 1000,
    onDrain: (summary) => log("settled webhook deliveries", summary),
    alsoRun: async () => {
      const summary = await drainOutbox(store, publisher, { ...relay, limit: 100 });
      if (summary.claimed > 0) log("relayed outbox messages", summary);
      return summary.claimed;
    },
  });
  await new Promise<void>((resolve) => (metricsServer === null ? resolve() : metricsServer.close(() => resolve())));
  log("worker stopped");
}

main()
  .catch((error: unknown) => {
    console.error(error);
    process.exitCode = 1;
  })
  .finally(() => db.$disconnect());
