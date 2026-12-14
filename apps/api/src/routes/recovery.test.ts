import type { NormalizedEvent } from "@signaltrail/contracts";
import { readFileSync } from "node:fs";
import { afterEach, describe, expect, it } from "vitest";
import { drainDeliveries } from "../normalization/processor.js";
import { checkRunPayload, deploymentStatusPayload } from "../normalization/test-payloads.js";
import { drainOutbox, type OutboxEnvelope, type OutboxPublisher } from "../outbox/relay.js";
import { MAX_REQUEUES } from "../store/types.js";
import { setup } from "../test-support.js";
import { signPayload } from "../webhooks/signature.js";

const fixture = JSON.parse(
  readFileSync(new URL("../../../../packages/contracts/fixtures/checkout-outage.json", import.meta.url), "utf8"),
) as { events: NormalizedEvent[] };

let ctx = setup();
afterEach(async () => {
  await ctx.app.close();
  ctx = setup();
});

async function configured() {
  const ids = await ctx.twoWorkspaces();
  const secret = (await ctx.call("olivia", "POST", `/v1/workspaces/${ids.acme}/repositories/${ids.acmeRepo}/webhook-secret`)).json()
    .data.webhook.secret as string;
  const toAcme = (event: string, payload: unknown, deliveryId: string) => {
    const body = JSON.stringify(payload);
    return ctx.app.inject({
      method: "POST",
      url: `/v1/webhooks/github/${ids.acmeRepo}`,
      payload: body,
      headers: {
        "content-type": "application/json",
        "x-github-event": event,
        "x-github-delivery": deliveryId,
        "x-hub-signature-256": signPayload(secret, body),
      },
    });
  };
  return { ...ids, toAcme };
}

/** Makes storing events throw until the returned function is called. */
function breakEventStore() {
  const insert = ctx.store.insertEvent.bind(ctx.store);
  ctx.store.insertEvent = async () => {
    throw new Error("connection reset");
  };
  return () => {
    ctx.store.insertEvent = insert;
  };
}

class Recorder implements OutboxPublisher {
  readonly name = "recorder";
  readonly seen: OutboxEnvelope[] = [];
  failing = false;
  async publish(message: OutboxEnvelope) {
    this.seen.push(message);
    if (this.failing) throw new Error("queue unreachable");
  }
}

const noWait = { retryDelayMs: () => 0 };
const failedJobs = (ws: string, who: "olivia" | "marco" | "vera" | "gabe" = "vera", query = "") =>
  ctx.call(who, "GET", `/v1/workspaces/${ws}/failed-jobs${query}`);
const requeueDelivery = (ws: string, id: string, who: "olivia" | "marco" | "vera" | "gabe" = "marco") =>
  ctx.call(who, "POST", `/v1/workspaces/${ws}/webhook-deliveries/${id}/requeue`);
const requeueMessage = (ws: string, id: string, who: "olivia" | "marco" | "vera" | "gabe" = "marco") =>
  ctx.call(who, "POST", `/v1/workspaces/${ws}/outbox-messages/${id}/requeue`);

describe("failed webhook deliveries", () => {
  it("lists a delivery that ran out of attempts and normalizes it once requeued", async () => {
    const { acme, toAcme } = await configured();
    const recordId = (await toAcme("deployment_status", deploymentStatusPayload(), "d-1")).json().data.recordId as string;
    const repair = breakEventStore();
    await drainDeliveries(ctx.store, { ...noWait, maxAttempts: 3 });
    await drainDeliveries(ctx.store, { ...noWait, maxAttempts: 3 });

    const listed = await failedJobs(acme);
    expect(listed.statusCode).toBe(200);
    expect(listed.json()).toMatchObject({
      data: { deliveries: [{ id: recordId, processing: { status: "failed", attempts: 3 } }], outboxMessages: [] },
      truncated: { deliveries: false, outboxMessages: false },
      maxRequeues: MAX_REQUEUES,
    });
    expect(listed.json().data.deliveries[0].processing.note).toMatch(/^gave up after 3 attempts: .*connection reset/);

    repair();
    const res = await requeueDelivery(acme, recordId);
    expect(res.statusCode).toBe(200);
    expect(res.json().data.delivery.processing).toMatchObject({
      status: "pending",
      attempts: 3,
      processedAt: null,
      retryAfter: null,
      recovery: { attemptBase: 3, requeueCount: 1, requeuedAt: expect.any(String), requeuedById: "usr_marco" },
    });

    // Requeued work goes through the normal path: the event and its outbox message.
    expect(await drainDeliveries(ctx.store, noWait)).toMatchObject({ normalized: 1 });
    const [stored] = await ctx.store.listFailedDeliveries(acme, 10);
    expect(stored).toBeUndefined();
    const events = (await ctx.call("vera", "GET", `/v1/workspaces/${acme}/events`)).json().data;
    expect(events).toHaveLength(1);
    expect(await ctx.store.listOutboxMessages(acme, { limit: 10 })).toHaveLength(1);
    expect((await failedJobs(acme)).json().data.deliveries).toEqual([]);

    // Settled for good now: another requeue is refused.
    const again = await requeueDelivery(acme, recordId);
    expect(again.statusCode).toBe(409);
    expect(again.json().error).toMatchObject({ code: "job_not_failed", details: { status: "normalized" } });
  });

  it("gives a requeued delivery a fresh retry budget and keeps counting attempts", async () => {
    const { acme, toAcme } = await configured();
    const recordId = (await toAcme("check_run", checkRunPayload(), "d-1")).json().data.recordId as string;
    breakEventStore();
    const options = { ...noWait, maxAttempts: 2 };
    await drainDeliveries(ctx.store, options);
    await drainDeliveries(ctx.store, options);
    expect((await requeueDelivery(acme, recordId)).statusCode).toBe(200);

    // A pending delivery is still queued: a second requeue counts nothing.
    const pending = await requeueDelivery(acme, recordId, "olivia");
    expect(pending.statusCode).toBe(409);
    expect(pending.json().error).toMatchObject({ code: "job_not_failed", details: { status: "pending" } });

    // No backoff here, so one drain makes both attempts of the new budget.
    expect(await drainDeliveries(ctx.store, options)).toMatchObject({ retried: 1, failed: 1 });
    const [failed] = await ctx.store.listFailedDeliveries(acme, 10);
    expect(failed?.processing).toMatchObject({
      status: "failed",
      attempts: 4,
      recovery: { attemptBase: 2, requeueCount: 1 },
    });
    expect(failed?.processing.note).toMatch(/^gave up after 2 attempts/);
  });

  it("lets only maintainers of the delivery's workspace requeue it", async () => {
    const { acme, globex, toAcme } = await configured();
    const recordId = (await toAcme("deployment_status", deploymentStatusPayload(), "d-1")).json().data.recordId as string;
    breakEventStore();
    await drainDeliveries(ctx.store, { ...noWait, maxAttempts: 1 });

    expect((await requeueDelivery(acme, recordId, "vera")).statusCode).toBe(403);
    expect((await ctx.call(null, "POST", `/v1/workspaces/${acme}/webhook-deliveries/${recordId}/requeue`)).statusCode).toBe(401);
    // Another workspace's owner: the workspace is not theirs, and their own has no such delivery.
    expect((await requeueDelivery(acme, recordId, "gabe")).json().error.code).toBe("workspace_not_found");
    const foreign = await requeueDelivery(globex, recordId, "gabe");
    expect(foreign.statusCode).toBe(404);
    expect(foreign.json().error.code).toBe("delivery_not_found");
    expect((await failedJobs(globex, "gabe")).json().data.deliveries).toEqual([]);
    for (const id of ["dlv_missing", "not-an-id", "obx_abc"]) {
      expect((await requeueDelivery(acme, id)).json().error.code).toBe("delivery_not_found");
    }
    const [still] = await ctx.store.listFailedDeliveries(acme, 10);
    expect(still?.processing.recovery.requeueCount).toBe(0);
  });
});

describe("failed outbox messages", () => {
  async function failedMessages(maxAttempts: number) {
    const { acme, globex } = await configured();
    for (const name of ["checkout-service", "storefront-docs"]) {
      await ctx.call("olivia", "POST", `/v1/workspaces/${acme}/repositories`, { owner: "acme-demo", name });
    }
    const stored = await ctx.call("marco", "POST", `/v1/workspaces/${acme}/events`, {
      events: structuredClone(fixture.events).map((e) => ({ ...e, workspaceId: acme })),
    });
    expect(stored.statusCode).toBe(200);
    const publisher = new Recorder();
    publisher.failing = true;
    for (let i = 0; i < maxAttempts; i += 1) await drainOutbox(ctx.store, publisher, { ...noWait, maxAttempts });
    const failed = await ctx.store.listOutboxMessages(acme, { status: "failed", limit: 100 });
    expect(failed).toHaveLength(fixture.events.length);
    return { acme, globex, publisher, failed };
  }

  it("republishes a requeued message with its own ID and a fresh budget", async () => {
    const { acme, publisher, failed } = await failedMessages(2);
    const target = failed[0]!;
    const listed = (await failedJobs(acme)).json();
    expect(listed.data.outboxMessages).toHaveLength(fixture.events.length);
    expect(listed.data.outboxMessages[0]).toMatchObject({
      id: target.id,
      status: "failed",
      attempts: 2,
      lastError: expect.stringMatching(/^gave up after 2 attempts: Error: queue unreachable/),
      recovery: { attemptBase: 0, requeueCount: 0, requeuedAt: null, requeuedById: null },
    });
    expect(JSON.stringify(listed)).not.toContain("payload");

    const res = await requeueMessage(acme, target.id, "olivia");
    expect(res.statusCode).toBe(200);
    expect(res.json().data.outboxMessage).toMatchObject({
      status: "pending",
      attempts: 2,
      recovery: { attemptBase: 2, requeueCount: 1, requeuedById: "usr_olivia" },
    });

    publisher.failing = false;
    publisher.seen.length = 0;
    expect(await drainOutbox(ctx.store, publisher, { ...noWait, maxAttempts: 2 })).toMatchObject({ claimed: 1, published: 1 });
    expect(publisher.seen).toEqual([expect.objectContaining({ id: target.id, attempt: 3 })]);
    // The others stay failed until someone requeues them.
    expect(await ctx.store.listOutboxMessages(acme, { status: "failed", limit: 100 })).toHaveLength(fixture.events.length - 1);
    expect((await requeueMessage(acme, target.id)).json().error).toMatchObject({
      code: "job_not_failed",
      details: { status: "published" },
    });
  });

  it("stops requeueing after the limit", async () => {
    const { acme, globex, publisher, failed } = await failedMessages(1);
    const id = failed[0]!.id;
    for (let i = 1; i <= MAX_REQUEUES; i += 1) {
      expect((await requeueMessage(acme, id)).statusCode).toBe(200);
      expect(await drainOutbox(ctx.store, publisher, { ...noWait, maxAttempts: 1 })).toMatchObject({ claimed: 1, failed: 1 });
    }
    const refused = await requeueMessage(acme, id);
    expect(refused.statusCode).toBe(409);
    expect(refused.json().error).toMatchObject({
      code: "requeue_limit_reached",
      details: { requeueCount: MAX_REQUEUES, max: MAX_REQUEUES },
    });
    const [message] = (await ctx.store.listOutboxMessages(acme, { status: "failed", limit: 100 })).filter((m) => m.id === id);
    expect(message).toMatchObject({ attempts: MAX_REQUEUES + 1, recovery: { attemptBase: MAX_REQUEUES } });

    expect((await requeueMessage(acme, id, "vera")).statusCode).toBe(403);
    expect((await requeueMessage(globex, id, "gabe")).json().error.code).toBe("outbox_message_not_found");
    expect((await requeueMessage(acme, "dlv_abc")).json().error.code).toBe("outbox_message_not_found");
  });

  it("validates the list query and cuts long lists", async () => {
    const { acme } = await failedMessages(1);
    expect((await failedJobs(acme, "vera", "?limit=0")).statusCode).toBe(400);
    expect((await failedJobs(acme, "vera", "?limit=101")).statusCode).toBe(400);
    expect((await failedJobs(acme, "vera", "?status=failed")).statusCode).toBe(400);
    const cut = (await failedJobs(acme, "vera", "?limit=2")).json();
    expect(cut.data.outboxMessages).toHaveLength(2);
    expect(cut.truncated).toEqual({ deliveries: false, outboxMessages: true });
    expect((await failedJobs(acme, "gabe")).statusCode).toBe(404);
  });
});
