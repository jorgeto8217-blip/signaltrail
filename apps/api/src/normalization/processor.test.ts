import { afterEach, describe, expect, it } from "vitest";
import { setup } from "../test-support.js";
import { signPayload } from "../webhooks/signature.js";
import { drainDeliveries, processOne } from "./processor.js";
import { checkRunPayload, deploymentStatusPayload, pullRequestPayload } from "./test-payloads.js";

let ctx = setup();
afterEach(async () => {
  await ctx.app.close();
  ctx = setup();
});

async function configured() {
  const ids = await ctx.twoWorkspaces();
  const secret = async (who: "olivia" | "gabe", ws: string, repo: string) =>
    (await ctx.call(who, "POST", `/v1/workspaces/${ws}/repositories/${repo}/webhook-secret`)).json().data.webhook
      .secret as string;
  const acmeSecret = await secret("olivia", ids.acme, ids.acmeRepo);
  const globexSecret = await secret("gabe", ids.globex, ids.globexRepo);
  const send = (repo: string, key: string, event: string, payload: unknown, deliveryId: string) => {
    const body = JSON.stringify(payload);
    return ctx.app.inject({
      method: "POST",
      url: `/v1/webhooks/github/${repo}`,
      payload: body,
      headers: {
        "content-type": "application/json",
        "x-github-event": event,
        "x-github-delivery": deliveryId,
        "x-hub-signature-256": signPayload(key, body),
      },
    });
  };
  return {
    ...ids,
    toAcme: (event: string, payload: unknown, deliveryId: string) => send(ids.acmeRepo, acmeSecret, event, payload, deliveryId),
    toGlobex: (event: string, payload: unknown, deliveryId: string) =>
      send(ids.globexRepo, globexSecret, event, payload, deliveryId),
  };
}

const events = async (ws: string, who: "olivia" | "gabe" = "olivia") =>
  (await ctx.call(who, "GET", `/v1/workspaces/${ws}/events`)).json().data as { id: string }[];

const deliveries = async (ws: string, repo: string, who: "olivia" | "gabe" = "olivia") =>
  (await ctx.call(who, "GET", `/v1/workspaces/${ws}/repositories/${repo}/webhook-deliveries`)).json().data as {
    id: string;
    deliveryId: string;
    receiveCount: number;
    processing: { status: string; attempts: number; note: string | null; eventId: string | null; processedAt: string | null };
  }[];

describe("normalization worker", () => {
  it("turns stored deliveries into timeline events with provenance", async () => {
    const { acme, acmeRepo, toAcme } = await configured();
    expect((await toAcme("pull_request", pullRequestPayload(), "d-pr")).statusCode).toBe(202);
    const check = await toAcme("check_run", checkRunPayload(), "d-check");
    await toAcme("deployment_status", deploymentStatusPayload(), "d-deploy");
    expect(await events(acme)).toEqual([]);

    const summary = await drainDeliveries(ctx.store);
    expect(summary).toEqual({ processed: 3, normalized: 3, duplicate: 0, ignored: 0, failed: 0, retried: 0 });

    const timeline = await events(acme);
    expect(timeline.map((e) => e.id)).toEqual(["evt_gh_pr_1412000001", "evt_gh_check_9002", "evt_gh_deploy_status_5001"]);
    const detail = (await ctx.call("olivia", "GET", `/v1/workspaces/${acme}/events/evt_gh_check_9002`)).json().data;
    expect(detail.provenance).toEqual({ deliveryId: check.json().data.recordId, receivedAt: expect.any(String) });
    expect(detail.repositoryId).toBe(acmeRepo);

    const stored = await deliveries(acme, acmeRepo);
    expect(stored.map((d) => [d.deliveryId, d.processing.status, d.processing.eventId, d.processing.attempts])).toEqual([
      ["d-deploy", "normalized", "evt_gh_deploy_status_5001", 1],
      ["d-check", "normalized", "evt_gh_check_9002", 1],
      ["d-pr", "normalized", "evt_gh_pr_1412000001", 1],
    ]);
    expect(stored.every((d) => d.processing.processedAt !== null)).toBe(true);
  });

  it("produces one event when GitHub redelivers, before or after the worker ran", async () => {
    const { acme, acmeRepo, toAcme } = await configured();
    await toAcme("deployment_status", deploymentStatusPayload(), "d-1");
    await toAcme("deployment_status", deploymentStatusPayload(), "d-1");
    await drainDeliveries(ctx.store);
    expect((await toAcme("deployment_status", deploymentStatusPayload(), "d-1")).json().data.status).toBe("duplicate");
    expect(await drainDeliveries(ctx.store)).toMatchObject({ processed: 0 });

    expect((await events(acme)).map((e) => e.id)).toEqual(["evt_gh_deploy_status_5001"]);
    const [stored] = await deliveries(acme, acmeRepo);
    expect(stored).toMatchObject({ receiveCount: 3, processing: { status: "normalized", attempts: 1 } });
  });

  it("marks a second delivery about the same object as a duplicate of its event", async () => {
    const { acme, acmeRepo, toAcme } = await configured();
    await toAcme("check_run", checkRunPayload(), "d-first");
    // Same check run in a delivery with another ID (e.g. a second hook on the repository).
    await toAcme("check_run", { ...checkRunPayload(), installation: { id: 1 } }, "d-second");
    expect(await drainDeliveries(ctx.store)).toMatchObject({ normalized: 1, duplicate: 1 });

    expect((await events(acme)).map((e) => e.id)).toEqual(["evt_gh_check_9002"]);
    const second = (await deliveries(acme, acmeRepo)).find((d) => d.deliveryId === "d-second");
    expect(second?.processing).toMatchObject({
      status: "duplicate",
      eventId: "evt_gh_check_9002",
      note: "already recorded from another delivery",
    });
  });

  it("records why a delivery was ignored or failed, and stores no event for it", async () => {
    const { acme, acmeRepo, toAcme } = await configured();
    await toAcme("issues", { action: "opened", repository: { full_name: "acme-demo/checkout" } }, "d-issue");
    await toAcme("check_run", checkRunPayload({ action: "rerequested" }), "d-rerun");
    await toAcme(
      "deployment_status",
      { ...deploymentStatusPayload(), deployment: { id: 77, sha: "not-a-sha", environment: "production" } },
      "d-bad",
    );
    expect(await drainDeliveries(ctx.store)).toMatchObject({ processed: 3, ignored: 2, failed: 1 });

    expect(await events(acme)).toEqual([]);
    const byId = Object.fromEntries((await deliveries(acme, acmeRepo)).map((d) => [d.deliveryId, d.processing]));
    expect(byId["d-issue"]).toMatchObject({ status: "ignored", note: "issues events are not part of the timeline", eventId: null });
    expect(byId["d-rerun"]).toMatchObject({ status: "ignored", note: 'check_run action "rerequested" is not recorded' });
    expect(byId["d-bad"]).toMatchObject({ status: "failed", eventId: null });
    expect(byId["d-bad"]?.note).toContain("deployment.sha");
  });

  it("files events in the delivery's own workspace only", async () => {
    const { acme, globex, toAcme, toGlobex } = await configured();
    // Both workspaces see the same GitHub object ID; each gets its own event.
    await toAcme("deployment_status", deploymentStatusPayload(), "d-a");
    await toGlobex("deployment_status", deploymentStatusPayload({ fullName: "globex/payments" }), "d-g");
    expect(await drainDeliveries(ctx.store)).toMatchObject({ normalized: 2 });

    const acmeEvents = (await ctx.call("olivia", "GET", `/v1/workspaces/${acme}/events`)).json().data;
    const globexEvents = (await ctx.call("gabe", "GET", `/v1/workspaces/${globex}/events`)).json().data;
    expect(acmeEvents.map((e: { repository: { owner: string } }) => e.repository.owner)).toEqual(["acme-demo"]);
    expect(globexEvents.map((e: { repository: { owner: string } }) => e.repository.owner)).toEqual(["globex"]);
    expect((await ctx.call("gabe", "GET", `/v1/workspaces/${acme}/events`)).statusCode).toBe(404);
  });

  it("retries an attempt that throws later, then gives up after the last attempt", async () => {
    const { acme, acmeRepo, toAcme } = await configured();
    await toAcme("deployment_status", deploymentStatusPayload(), "d-1");
    const insert = ctx.store.insertEvent.bind(ctx.store);
    ctx.store.insertEvent = async () => {
      throw new Error("connection reset");
    };

    let now = new Date("2026-03-10T15:00:00Z");
    const options = { clock: () => now, maxAttempts: 3, retryDelayMs: (n: number) => n * 1000 };
    expect(await drainDeliveries(ctx.store, options)).toMatchObject({ processed: 0, retried: 1 });
    let [stored] = await deliveries(acme, acmeRepo);
    expect(stored?.processing).toMatchObject({ status: "pending", attempts: 1, eventId: null });
    expect(stored?.processing.note).toContain("connection reset");

    // Not due yet: nothing happens.
    expect(await processOne(ctx.store, options)).toBeNull();
    now = new Date(now.getTime() + 1000);
    expect(await drainDeliveries(ctx.store, options)).toMatchObject({ retried: 1 });
    now = new Date(now.getTime() + 2000);
    expect(await drainDeliveries(ctx.store, options)).toMatchObject({ processed: 1, failed: 1, retried: 0 });
    [stored] = await deliveries(acme, acmeRepo);
    expect(stored?.processing).toMatchObject({ status: "failed", attempts: 3 });
    expect(stored?.processing.note).toMatch(/^gave up after 3 attempts: .*connection reset/);
    expect(await events(acme)).toEqual([]);

    // A failed delivery is final; later deliveries still go through.
    ctx.store.insertEvent = insert;
    await toAcme("check_run", checkRunPayload(), "d-2");
    expect(await drainDeliveries(ctx.store, options)).toMatchObject({ processed: 1, normalized: 1 });
  });

  it("settles a delivery once even when it recovers on a retry", async () => {
    const { acme, acmeRepo, toAcme } = await configured();
    await toAcme("deployment_status", deploymentStatusPayload(), "d-1");
    const insert = ctx.store.insertEvent.bind(ctx.store);
    let failures = 1;
    ctx.store.insertEvent = async (input) => {
      if (failures-- > 0) throw new Error("deadlock detected");
      return insert(input);
    };
    let now = new Date("2026-03-10T15:00:00Z");
    const options = { clock: () => now, retryDelayMs: () => 500 };
    await drainDeliveries(ctx.store, options);
    now = new Date(now.getTime() + 500);
    expect(await drainDeliveries(ctx.store, options)).toMatchObject({ normalized: 1 });
    const [stored] = await deliveries(acme, acmeRepo);
    expect(stored?.processing).toMatchObject({ status: "normalized", attempts: 2, note: null, eventId: "evt_gh_deploy_status_5001" });
    expect(await events(acme)).toHaveLength(1);
  });
});
