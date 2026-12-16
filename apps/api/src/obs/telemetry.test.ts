import { createServer, type IncomingMessage } from "node:http";
import type { AddressInfo } from "node:net";
import { readFileSync } from "node:fs";
import type { NormalizedEvent } from "@signaltrail/contracts";
import { afterEach, describe, expect, it } from "vitest";
import { drainDeliveries } from "../normalization/processor.js";
import { deploymentStatusPayload, pullRequestPayload } from "../normalization/test-payloads.js";
import { drainOutbox, HttpPublisher } from "../outbox/relay.js";
import { setup } from "../test-support.js";
import { signPayload } from "../webhooks/signature.js";
import { Metrics } from "./metrics.js";
import { createTelemetry, metricsAuthorized, metricsTokenFromEnv, serveMetrics } from "./telemetry.js";
import { MemorySpanSink, parseTraceparent, Tracer } from "./trace.js";

const fixture = JSON.parse(
  readFileSync(new URL("../../../../packages/contracts/fixtures/checkout-outage.json", import.meta.url), "utf8"),
) as { events: NormalizedEvent[] };

const METRICS_TOKEN = "mtk_test_0123456789abcdef";
const TRACE = "4bf92f3577b34da6a3ce929d0e0e4736";

function observed(options: { metricsToken?: string } = { metricsToken: METRICS_TOKEN }) {
  const sink = new MemorySpanSink();
  const telemetry = createTelemetry({ tracer: new Tracer({ sink }), metrics: new Metrics(), ...options });
  return { sink, telemetry, ...setup({ telemetry }) };
}

let ctx = observed();
afterEach(async () => {
  await ctx.app.close();
  ctx = observed();
});

const scrape = async (authorization?: string) =>
  ctx.app.inject({ method: "GET", url: "/metrics", headers: authorization === undefined ? {} : { authorization } });

async function configured() {
  const ids = await ctx.twoWorkspaces();
  const secret = (await ctx.call("olivia", "POST", `/v1/workspaces/${ids.acme}/repositories/${ids.acmeRepo}/webhook-secret`)).json()
    .data.webhook.secret as string;
  const send = (event: string, payload: unknown, deliveryId: string, key = secret) => {
    const body = JSON.stringify(payload);
    return ctx.app.inject({
      method: "POST",
      url: `/v1/webhooks/github/${ids.acmeRepo}`,
      payload: body,
      headers: {
        "content-type": "application/json",
        "x-github-event": event,
        "x-github-delivery": deliveryId,
        "x-hub-signature-256": signPayload(key, body),
      },
    });
  };
  return { ...ids, send };
}

describe("request traces", () => {
  it("joins an incoming traceparent and answers with the server span", async () => {
    const res = await ctx.app.inject({ method: "GET", url: "/health", headers: { traceparent: `00-${TRACE}-00f067aa0ba902b7-01` } });
    const answered = parseTraceparent(res.headers.traceresponse as string);
    expect(answered?.traceId).toBe(TRACE);
    const [span] = ctx.sink.named("http.request");
    expect(span).toMatchObject({
      traceId: TRACE,
      spanId: answered?.spanId,
      parentSpanId: "00f067aa0ba902b7",
      status: "ok",
      attributes: { "http.method": "GET", "http.route": "/health", "http.status_code": 200 },
    });
  });

  it("starts a new trace for a malformed traceparent", async () => {
    const res = await ctx.app.inject({ method: "GET", url: "/health", headers: { traceparent: "00-zz-yy-01" } });
    const answered = parseTraceparent(res.headers.traceresponse as string);
    expect(answered?.traceId).toMatch(/^[0-9a-f]{32}$/);
    expect(ctx.sink.named("http.request")[0]?.parentSpanId).toBeNull();
  });

  it("records the route pattern, never the concrete URL", async () => {
    const { acme } = await ctx.twoWorkspaces();
    await ctx.call("vera", "GET", `/v1/workspaces/${acme}/events`);
    await ctx.app.inject({ method: "GET", url: "/nowhere/ws_secret" });
    const routes = ctx.sink.named("http.request").map((s) => s.attributes["http.route"]);
    expect(routes).toContain("/v1/workspaces/:workspaceId/events");
    expect(routes).toContain("unmatched");
    const text = (await scrape(`Bearer ${METRICS_TOKEN}`)).body;
    expect(text).toContain('route="/v1/workspaces/:workspaceId/events",status="2xx"');
    expect(text).not.toContain(acme);
    expect(text).not.toContain("ws_secret");
  });
});

describe("GET /metrics", () => {
  it("is not served without a token", async () => {
    await ctx.app.close();
    ctx = observed({});
    const res = await scrape(`Bearer ${METRICS_TOKEN}`);
    expect(res.statusCode).toBe(404);
  });

  it("needs the bearer token", async () => {
    expect((await scrape()).statusCode).toBe(401);
    expect((await scrape("Bearer wrong")).statusCode).toBe(401);
    expect((await scrape(`Bearer ${METRICS_TOKEN}x`)).statusCode).toBe(401);
    const ok = await scrape(`Bearer ${METRICS_TOKEN}`);
    expect(ok.statusCode).toBe(200);
    expect(ok.headers["content-type"]).toBe("text/plain; version=0.0.4; charset=utf-8");
    expect(ok.headers["cache-control"]).toBe("no-store");
  });

  it("refuses short tokens from the environment", () => {
    expect(metricsTokenFromEnv(undefined)).toBeUndefined();
    expect(metricsTokenFromEnv("")).toBeUndefined();
    expect(() => metricsTokenFromEnv("short")).toThrow("METRICS_TOKEN");
    expect(metricsAuthorized(METRICS_TOKEN, `bearer ${METRICS_TOKEN}`)).toBe(false);
  });
});

describe("ingest metrics", () => {
  it("counts replayed events by outcome in a child span of the request", async () => {
    const { acme } = await ctx.twoWorkspaces();
    for (const name of ["checkout-service", "storefront-docs"]) {
      await ctx.call("olivia", "POST", `/v1/workspaces/${acme}/repositories`, { owner: "acme-demo", name });
    }
    const events = fixture.events.map((e) => ({ ...e, workspaceId: acme }));
    expect((await ctx.call("marco", "POST", `/v1/workspaces/${acme}/events`, { events })).statusCode).toBe(200);
    await ctx.call("marco", "POST", `/v1/workspaces/${acme}/events`, { events });

    const { metrics } = ctx.telemetry;
    expect(metrics.ingestedEvents.get({ path: "api", outcome: "created" })).toBe(events.length);
    expect(metrics.ingestedEvents.get({ path: "api", outcome: "duplicate" })).toBe(events.length);
    expect(metrics.ingestBatchSize.count({})).toBe(2);

    const [first] = ctx.sink.named("events.store");
    const parent = ctx.sink.spans.find((s) => s.spanId === first?.parentSpanId);
    expect(parent?.name).toBe("http.request");
    expect(first?.attributes).toMatchObject({ "workspace.id": acme, "events.offered": events.length, "events.created": events.length });
    // Spans carry IDs and counts only.
    const titles = fixture.events.flatMap((e) => ("title" in e.data ? [String(e.data.title)] : []));
    expect(titles.length).toBeGreaterThan(0);
    for (const title of titles) expect(JSON.stringify(ctx.sink.spans)).not.toContain(title);
  });

  it("labels webhook outcomes, using the event name only once the signature holds", async () => {
    const { send } = await configured();
    expect((await send("deployment_status", deploymentStatusPayload(), "d-1")).statusCode).toBe(202);
    expect((await send("deployment_status", deploymentStatusPayload(), "d-1")).statusCode).toBe(200);
    expect((await send("deployment_status", { ...deploymentStatusPayload(), action: "other" }, "d-1")).statusCode).toBe(409);
    expect((await send("ping", { repository: { full_name: "acme-demo/checkout" } }, "d-ping")).statusCode).toBe(200);
    expect((await send("issues", { repository: { full_name: "acme-demo/checkout" } }, "d-issue")).statusCode).toBe(202);
    expect((await send("deployment_status", deploymentStatusPayload(), "d-2", "whsec_forged")).statusCode).toBe(401);
    expect((await send("pull_request", { repository: { full_name: "other/repo" } }, "d-3")).statusCode).toBe(422);

    const { webhookDeliveries } = ctx.telemetry.metrics;
    expect(webhookDeliveries.get({ event: "deployment_status", outcome: "accepted" })).toBe(1);
    expect(webhookDeliveries.get({ event: "deployment_status", outcome: "duplicate" })).toBe(1);
    expect(webhookDeliveries.get({ event: "deployment_status", outcome: "conflict" })).toBe(1);
    expect(webhookDeliveries.get({ event: "ping", outcome: "pong" })).toBe(1);
    expect(webhookDeliveries.get({ event: "other", outcome: "accepted" })).toBe(1);
    expect(webhookDeliveries.get({ event: "unknown", outcome: "invalid_signature" })).toBe(1);
    expect(webhookDeliveries.get({ event: "deployment_status", outcome: "invalid_signature" })).toBe(0);
    expect(webhookDeliveries.get({ event: "pull_request", outcome: "repository_mismatch" })).toBe(1);
    expect(ctx.telemetry.metrics.webhookBytes.get({})).toBeGreaterThan(0);
    expect(ctx.sink.named("webhook.receive").map((s) => s.attributes["webhook.outcome"])).toHaveLength(7);
  });

  it("records worker processing and passes the publish span on to the outbox consumer", async () => {
    const { send } = await configured();
    await send("pull_request", pullRequestPayload(), "d-pr");
    await send("deployment_status", deploymentStatusPayload(), "d-deploy");
    await send("issues", { repository: { full_name: "acme-demo/checkout" } }, "d-issue");

    const { telemetry } = ctx;
    const summary = await drainDeliveries(ctx.store, { telemetry });
    expect(summary).toMatchObject({ processed: 3, normalized: 2, ignored: 1 });
    expect(telemetry.metrics.deliveriesProcessed.get({ outcome: "normalized" })).toBe(2);
    expect(telemetry.metrics.deliveriesProcessed.get({ outcome: "ignored" })).toBe(1);
    expect(telemetry.metrics.ingestedEvents.get({ path: "worker", outcome: "created" })).toBe(2);
    expect(telemetry.metrics.deliveryLag.count({})).toBe(3);
    const processed = ctx.sink.named("delivery.process");
    expect(processed.map((s) => s.attributes["delivery.outcome"]).sort()).toEqual(["ignored", "normalized", "normalized"]);
    // A poll that found nothing leaves no span.
    await drainDeliveries(ctx.store, { telemetry });
    expect(ctx.sink.named("delivery.process")).toHaveLength(3);

    const seen: { traceparent: string | undefined }[] = [];
    const consumer = createServer((req: IncomingMessage, res) => {
      seen.push({ traceparent: req.headers.traceparent as string | undefined });
      req.resume();
      req.on("end", () => res.writeHead(seen.length === 1 ? 503 : 204).end());
    });
    await new Promise<void>((resolve) => consumer.listen(0, "127.0.0.1", resolve));
    try {
      const url = `http://127.0.0.1:${(consumer.address() as AddressInfo).port}/`;
      const relay = await drainOutbox(ctx.store, new HttpPublisher(url), { telemetry, retryDelayMs: () => 0 });
      expect(relay).toMatchObject({ published: 2, retried: 1 });
    } finally {
      await new Promise<void>((resolve) => consumer.close(() => resolve()));
    }
    expect(telemetry.metrics.outboxMessages.get({ outcome: "published" })).toBe(2);
    expect(telemetry.metrics.outboxMessages.get({ outcome: "retried" })).toBe(1);
    const publishes = ctx.sink.named("outbox.publish");
    expect(publishes).toHaveLength(3);
    expect(seen.map((s) => parseTraceparent(s.traceparent)?.spanId).sort()).toEqual(publishes.map((s) => s.spanId).sort());
    const rounds = ctx.sink.named("outbox.relay");
    expect(publishes.every((p) => rounds.some((r) => r.spanId === p.parentSpanId && r.traceId === p.traceId))).toBe(true);
  });
});

describe("worker metrics server", () => {
  it("serves the same text with the same token rule", async () => {
    const telemetry = { ...createTelemetry(), metricsToken: METRICS_TOKEN };
    telemetry.metrics.outboxMessages.inc({ outcome: "published" }, 4);
    const server = await serveMetrics(telemetry, 0, "127.0.0.1");
    try {
      const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
      expect((await fetch(`${base}/metrics`)).status).toBe(401);
      expect((await fetch(`${base}/other`, { headers: { authorization: `Bearer ${METRICS_TOKEN}` } })).status).toBe(404);
      const ok = await fetch(`${base}/metrics`, { headers: { authorization: `Bearer ${METRICS_TOKEN}` } });
      expect(ok.status).toBe(200);
      expect(await ok.text()).toContain('signaltrail_outbox_messages_total{outcome="published"} 4');
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});
