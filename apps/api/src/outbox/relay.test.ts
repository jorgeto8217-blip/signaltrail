import { createServer, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { readFileSync } from "node:fs";
import type { NormalizedEvent } from "@signaltrail/contracts";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { drainDeliveries } from "../normalization/processor.js";
import { pullRequestPayload } from "../normalization/test-payloads.js";
import { setup } from "../test-support.js";
import { signPayload } from "../webhooks/signature.js";
import {
  defaultOutboxRetryDelay,
  drainOutbox,
  HttpPublisher,
  LogPublisher,
  relayOnce,
  type OutboxEnvelope,
  type OutboxPublisher,
} from "./relay.js";

const fixture = JSON.parse(
  readFileSync(new URL("../../../../packages/contracts/fixtures/checkout-outage.json", import.meta.url), "utf8"),
) as { events: NormalizedEvent[] };

let ctx = setup();
let acme: string;
let acmeRepo: string;
let globex: string;

beforeEach(async () => {
  ({ acme, acmeRepo, globex } = await ctx.twoWorkspaces());
  for (const name of ["checkout-service", "storefront-docs"]) {
    await ctx.call("olivia", "POST", `/v1/workspaces/${acme}/repositories`, { owner: "acme-demo", name });
  }
});

afterEach(async () => {
  await ctx.app.close();
  ctx = setup();
});

const storeOutage = () =>
  ctx.call("marco", "POST", `/v1/workspaces/${acme}/events`, {
    events: structuredClone(fixture.events).map((e) => ({ ...e, workspaceId: acme })),
  });

/** A publisher that records what it saw and fails while `failing` is set. */
class Recorder implements OutboxPublisher {
  readonly name = "recorder";
  readonly seen: OutboxEnvelope[] = [];
  failing: Error | null = null;
  async publish(message: OutboxEnvelope) {
    this.seen.push(message);
    if (this.failing !== null) throw this.failing;
  }
}

/** A clock the test moves by hand. */
function manualClock(start = Date.parse("2026-12-14T12:00:00Z")) {
  let now = start;
  return { clock: () => new Date(now), advance: (ms: number) => (now += ms) };
}

describe("outbox", () => {
  it("writes one message per newly stored event, never for duplicates", async () => {
    await storeOutage();
    await storeOutage();
    const messages = await ctx.store.listOutboxMessages(acme, { limit: 100 });
    expect(messages).toHaveLength(fixture.events.length);
    expect(messages.map((m) => m.subjectId).sort()).toEqual(fixture.events.map((e) => e.id).sort());
    const first = fixture.events[0]!;
    expect(messages.find((m) => m.subjectId === first.id)).toMatchObject({
      topic: "timeline.event_recorded",
      status: "pending",
      attempts: 0,
      payload: { eventId: first.id, kind: first.kind, commitSha: first.commitSha, occurredAt: new Date(first.occurredAt).toISOString() },
    });
    expect(await ctx.store.listOutboxMessages(globex, { limit: 100 })).toEqual([]);
  });

  it("writes a message when the worker normalizes a webhook delivery", async () => {
    const repo = acmeRepo;
    const secret = (await ctx.call("olivia", "POST", `/v1/workspaces/${acme}/repositories/${repo}/webhook-secret`)).json()
      .data.webhook.secret as string;
    const body = JSON.stringify(pullRequestPayload());
    await ctx.app.inject({
      method: "POST",
      url: `/v1/webhooks/github/${repo}`,
      payload: body,
      headers: {
        "content-type": "application/json",
        "x-github-event": "pull_request",
        "x-github-delivery": "d-1",
        "x-hub-signature-256": signPayload(secret, body),
      },
    });
    expect(await ctx.store.listOutboxMessages(acme, { limit: 10 })).toEqual([]);
    await drainDeliveries(ctx.store);
    const [message] = await ctx.store.listOutboxMessages(acme, { limit: 10 });
    expect(message).toMatchObject({ topic: "timeline.event_recorded", payload: { kind: "pull_request.merged", repositoryId: repo } });
  });

  it("publishes pending messages in creation order and marks them published", async () => {
    await storeOutage();
    const publisher = new Recorder();
    const summary = await drainOutbox(ctx.store, publisher, { batchSize: 3 });
    expect(summary).toEqual({ claimed: 8, published: 8, retried: 0, failed: 0, lost: 0 });
    const stored = await ctx.store.listOutboxMessages(acme, { limit: 100 });
    expect(publisher.seen.map((m) => m.id)).toEqual(stored.map((m) => m.id));
    expect(publisher.seen.every((m) => m.attempt === 1 && m.workspaceId === acme)).toBe(true);
    expect(stored.every((m) => m.status === "published" && m.publishedAt !== null && m.claimedUntil === null)).toBe(true);
    // Nothing is published twice once recorded.
    expect(await drainOutbox(ctx.store, publisher)).toMatchObject({ claimed: 0 });
  });

  it("keeps accepted work while the queue is down and publishes it once the queue is back", async () => {
    await storeOutage();
    const publisher = new Recorder();
    publisher.failing = new Error("connect ECONNREFUSED 127.0.0.1:6379");
    const { clock, advance } = manualClock();

    const down = await relayOnce(ctx.store, publisher, { clock });
    expect(down).toMatchObject({ claimed: 8, retried: 8, published: 0 });
    let stored = await ctx.store.listOutboxMessages(acme, { limit: 100 });
    expect(stored.every((m) => m.status === "pending" && m.attempts === 1)).toBe(true);
    expect(stored[0]!.lastError).toBe("Error: connect ECONNREFUSED 127.0.0.1:6379");
    expect(stored[0]!.availableAt.getTime()).toBe(clock().getTime() + defaultOutboxRetryDelay(1));

    // Not due yet: a failing queue cannot make the relay spin.
    expect(await relayOnce(ctx.store, publisher, { clock })).toMatchObject({ claimed: 0 });

    publisher.failing = null;
    advance(defaultOutboxRetryDelay(1));
    expect(await drainOutbox(ctx.store, publisher, { clock })).toMatchObject({ claimed: 8, published: 8 });
    stored = await ctx.store.listOutboxMessages(acme, { limit: 100 });
    expect(stored.every((m) => m.status === "published" && m.attempts === 2)).toBe(true);
    // Same message IDs on the retry, so consumers can drop the repeats.
    expect(new Set(publisher.seen.map((m) => m.id)).size).toBe(8);
  });

  it("gives up after maxAttempts and leaves the rest of the queue moving", async () => {
    await ctx.call("marco", "POST", `/v1/workspaces/${acme}/events`, {
      events: [{ ...structuredClone(fixture.events[0]!), workspaceId: acme }],
    });
    const publisher = new Recorder();
    publisher.failing = new Error("boom");
    const { clock, advance } = manualClock();
    for (let attempt = 1; attempt <= 3; attempt += 1) {
      const round = await relayOnce(ctx.store, publisher, { clock, maxAttempts: 3 });
      expect(round).toMatchObject(attempt < 3 ? { retried: 1 } : { failed: 1 });
      advance(defaultOutboxRetryDelay(attempt));
    }
    const [message] = await ctx.store.listOutboxMessages(acme, { limit: 10 });
    expect(message).toMatchObject({ status: "failed", attempts: 3, lastError: "gave up after 3 attempts: Error: boom" });
    expect(await ctx.store.listOutboxMessages(acme, { status: "failed", limit: 10 })).toHaveLength(1);

    advance(24 * 3600 * 1000);
    publisher.failing = null;
    await ctx.call("marco", "POST", `/v1/workspaces/${acme}/events`, {
      events: [{ ...structuredClone(fixture.events[1]!), workspaceId: acme }],
    });
    expect(await relayOnce(ctx.store, publisher, { clock, maxAttempts: 3 })).toMatchObject({ claimed: 1, published: 1 });
    expect(publisher.seen.filter((m) => m.id === message!.id)).toHaveLength(3);
  });

  it("re-publishes a message whose relay died after claiming it, once the lease expires", async () => {
    await ctx.call("marco", "POST", `/v1/workspaces/${acme}/events`, {
      events: [{ ...structuredClone(fixture.events[0]!), workspaceId: acme }],
    });
    const { clock, advance } = manualClock();
    // A relay claims the message and dies before publishing or recording anything.
    const [claimed] = await ctx.store.claimOutboxMessages({ now: clock(), leaseMs: 30_000, limit: 10, maxAttempts: 8 });
    expect(claimed).toMatchObject({ attempts: 1 });

    const publisher = new Recorder();
    expect(await relayOnce(ctx.store, publisher, { clock, leaseMs: 30_000 })).toMatchObject({ claimed: 0 });
    advance(30_000);
    expect(await relayOnce(ctx.store, publisher, { clock, leaseMs: 30_000 })).toMatchObject({ claimed: 1, published: 1 });
    expect(publisher.seen[0]).toMatchObject({ id: claimed!.id, attempt: 2 });

    // The dead relay's late result belongs to an old claim and is not recorded.
    expect(await ctx.store.markOutboxPublished(claimed!.id, 1, clock())).toBeNull();
  });

  it("fails a message whose last allowed claim expired without a result", async () => {
    await ctx.call("marco", "POST", `/v1/workspaces/${acme}/events`, {
      events: [{ ...structuredClone(fixture.events[0]!), workspaceId: acme }],
    });
    const { clock, advance } = manualClock();
    await ctx.store.claimOutboxMessages({ now: clock(), leaseMs: 1000, limit: 1, maxAttempts: 1 });
    advance(1000);
    expect(await relayOnce(ctx.store, new Recorder(), { clock, maxAttempts: 1 })).toMatchObject({ claimed: 0 });
    const [message] = await ctx.store.listOutboxMessages(acme, { limit: 1 });
    expect(message).toMatchObject({ status: "failed", attempts: 1, claimedUntil: null });
    expect(message!.lastError).toBe("claim expired without a result after 1 attempts");
  });

  it("refuses a retry bound outside 1–100", async () => {
    for (const maxAttempts of [0, 101, 1.5]) {
      await expect(relayOnce(ctx.store, new Recorder(), { maxAttempts })).rejects.toThrow(RangeError);
    }
  });

  it("strips control characters and clips long publish errors", async () => {
    await ctx.call("marco", "POST", `/v1/workspaces/${acme}/events`, {
      events: [{ ...structuredClone(fixture.events[0]!), workspaceId: acme }],
    });
    const publisher = new Recorder();
    publisher.failing = new Error(`bad\nline${"x".repeat(1000)}`);
    await relayOnce(ctx.store, publisher);
    const [message] = await ctx.store.listOutboxMessages(acme, { limit: 1 });
    expect(message!.lastError).toMatch(/^Error: bad linex+…$/);
    expect(message!.lastError!.length).toBeLessThanOrEqual(400);
  });
});

describe("publishers", () => {
  const envelope: OutboxEnvelope = {
    id: "obx_test",
    workspaceId: "ws_test",
    topic: "timeline.event_recorded",
    subjectId: "evt_test",
    payload: { eventId: "evt_test" },
    createdAt: "2026-12-14T12:00:00.000Z",
    attempt: 1,
  };

  it("writes one JSON line per message", async () => {
    const lines: string[] = [];
    await new LogPublisher((line) => lines.push(line)).publish(envelope);
    expect(lines.map((l) => JSON.parse(l))).toEqual([{ msg: "outbox message", ...envelope }]);
  });

  describe("HTTP", () => {
    let server: Server;
    let url: string;
    let status = 202;
    const received: { headers: IncomingMessage["headers"]; body: unknown }[] = [];

    beforeEach(async () => {
      received.length = 0;
      status = 202;
      server = createServer((req, res) => {
        let body = "";
        req.on("data", (chunk) => (body += chunk));
        req.on("end", () => {
          received.push({ headers: req.headers, body: JSON.parse(body) });
          res.statusCode = status;
          res.end("ok");
        });
      });
      await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
      url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/consume`;
    });

    afterEach(() => new Promise<void>((resolve) => server.close(() => resolve())));

    it("posts the message with its ID as the idempotency key", async () => {
      await new HttpPublisher(url, { token: "secret-token" }).publish(envelope);
      expect(received).toHaveLength(1);
      expect(received[0]!.body).toEqual(envelope);
      expect(received[0]!.headers["idempotency-key"]).toBe("obx_test");
      expect(received[0]!.headers.authorization).toBe("Bearer secret-token");
    });

    it("treats a non-2xx answer as not accepted", async () => {
      status = 503;
      await expect(new HttpPublisher(url).publish(envelope)).rejects.toThrow("consumer answered HTTP 503");
    });

    it("fails when the consumer is unreachable", async () => {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await expect(new HttpPublisher(url, { timeoutMs: 2000 }).publish(envelope)).rejects.toThrow();
      server = createServer();
      await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    });

    it("refuses non-HTTP URLs", () => {
      expect(() => new HttpPublisher("file:///etc/passwd")).toThrow(TypeError);
    });
  });
});
