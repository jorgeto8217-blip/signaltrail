import { createHash } from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";
import { setup } from "../test-support.js";
import { signPayload } from "../webhooks/signature.js";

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
  return {
    ...ids,
    acmeSecret: await secret("olivia", ids.acme, ids.acmeRepo),
    globexSecret: await secret("gabe", ids.globex, ids.globexRepo),
    acmePath: `/v1/webhooks/github/${ids.acmeRepo}`,
    globexPath: `/v1/webhooks/github/${ids.globexRepo}`,
  };
}

function body(fullName = "acme-demo/checkout", extra: object = {}) {
  return JSON.stringify({ action: "created", repository: { full_name: fullName }, ...extra });
}

function deliver(path: string, secret: string, payload: string, deliveryId: string, event = "deployment_status") {
  return ctx.app.inject({
    method: "POST",
    url: path,
    payload,
    headers: {
      "content-type": "application/json",
      "x-github-event": event,
      "x-github-delivery": deliveryId,
      "x-hub-signature-256": signPayload(secret, payload),
    },
  });
}

const listUrl = (ws: string, repo: string, query = "") =>
  `/v1/workspaces/${ws}/repositories/${repo}/webhook-deliveries${query}`;

describe("webhook delivery records", () => {
  it("records a verified delivery with its hash, size and action", async () => {
    const { acme, acmeRepo, acmeSecret, acmePath } = await configured();
    const payload = body();
    const res = await deliver(acmePath, acmeSecret, payload, "d-1");
    expect(res.statusCode).toBe(202);

    const list = await ctx.call("vera", "GET", listUrl(acme, acmeRepo));
    expect(list.statusCode).toBe(200);
    expect(list.json()).toEqual({
      data: [
        {
          id: res.json().data.recordId,
          repositoryId: acmeRepo,
          deliveryId: "d-1",
          event: "deployment_status",
          action: "created",
          payloadSha256: createHash("sha256").update(payload).digest("hex"),
          payloadBytes: Buffer.byteLength(payload),
          receivedAt: expect.any(String),
          lastReceivedAt: expect.any(String),
          receiveCount: 1,
          processing: {
            status: "pending",
            attempts: 0,
            processedAt: null,
            note: null,
            eventId: null,
            retryAfter: null,
            recovery: { attemptBase: 0, requeueCount: 0, requeuedAt: null, requeuedById: null },
          },
        },
      ],
      nextCursor: null,
    });
    expect(list.body).not.toContain("full_name");
  });

  it("counts a redelivery of the same bytes instead of storing it again", async () => {
    const { acme, acmeRepo, acmeSecret, acmePath } = await configured();
    const payload = body();
    const first = await deliver(acmePath, acmeSecret, payload, "d-1");
    const again = await deliver(acmePath, acmeSecret, payload, "d-1");
    expect(again.statusCode).toBe(200);
    expect(again.json().data).toMatchObject({ status: "duplicate", recordId: first.json().data.recordId, receiveCount: 2 });

    const [only, ...rest] = (await ctx.call("olivia", "GET", listUrl(acme, acmeRepo))).json().data;
    expect(rest).toEqual([]);
    expect(only.receiveCount).toBe(2);
    expect(Date.parse(only.lastReceivedAt)).toBeGreaterThan(Date.parse(only.receivedAt));
  });

  it("keeps the first delivery when its ID comes back with other content", async () => {
    const { acme, acmeRepo, acmeSecret, acmePath } = await configured();
    const original = body();
    const first = await deliver(acmePath, acmeSecret, original, "d-1");
    const recordId = first.json().data.recordId as string;

    for (const res of [
      await deliver(acmePath, acmeSecret, body("acme-demo/checkout", { action: "deleted" }), "d-1"),
      await deliver(acmePath, acmeSecret, original, "d-1", "check_run"),
    ]) {
      expect(res.statusCode).toBe(409);
      expect(res.json().error).toMatchObject({ code: "delivery_conflict", details: { recordId } });
    }

    const [stored] = (await ctx.call("olivia", "GET", listUrl(acme, acmeRepo))).json().data;
    expect(stored).toMatchObject({
      event: "deployment_status",
      action: "created",
      payloadSha256: createHash("sha256").update(original).digest("hex"),
      receiveCount: 1,
    });
  });

  it("stores one record for concurrent redeliveries", async () => {
    const { acme, acmeRepo, acmeSecret, acmePath } = await configured();
    const payload = body();
    const answers = await Promise.all(
      Array.from({ length: 20 }, () => deliver(acmePath, acmeSecret, payload, "d-race")),
    );
    expect(answers.filter((r) => r.statusCode === 202)).toHaveLength(1);
    expect(answers.filter((r) => r.statusCode === 200)).toHaveLength(19);
    expect(new Set(answers.map((r) => r.json().data.recordId)).size).toBe(1);

    const list = (await ctx.call("olivia", "GET", listUrl(acme, acmeRepo))).json().data;
    expect(list).toHaveLength(1);
    expect(list[0].receiveCount).toBe(20);
  });

  it("does not record pings or refused deliveries", async () => {
    const { acme, acmeRepo, acmeSecret, acmePath } = await configured();
    expect((await deliver(acmePath, acmeSecret, body(), "d-ping", "ping")).statusCode).toBe(200);
    expect((await deliver(acmePath, `whsec_${"1".repeat(64)}`, body(), "d-bad")).statusCode).toBe(401);
    expect((await deliver(acmePath, acmeSecret, body("globex/payments"), "d-other")).statusCode).toBe(422);
    expect((await ctx.call("olivia", "GET", listUrl(acme, acmeRepo))).json().data).toEqual([]);
  });

  it("keeps the same delivery ID apart per repository", async () => {
    const ids = await configured();
    const a = await deliver(ids.acmePath, ids.acmeSecret, body(), "d-shared");
    const g = await deliver(ids.globexPath, ids.globexSecret, body("globex/payments"), "d-shared");
    expect([a.statusCode, g.statusCode]).toEqual([202, 202]);
    expect(a.json().data.recordId).not.toBe(g.json().data.recordId);
    expect((await ctx.call("gabe", "GET", listUrl(ids.globex, ids.globexRepo))).json().data).toHaveLength(1);
  });

  it("records a missing or non-string action as null", async () => {
    const { acme, acmeRepo, acmeSecret, acmePath } = await configured();
    await deliver(acmePath, acmeSecret, JSON.stringify({ repository: { full_name: "acme-demo/checkout" } }), "d-1", "push");
    await deliver(acmePath, acmeSecret, body("acme-demo/checkout", { action: 7 }), "d-2", "push");
    const list = (await ctx.call("olivia", "GET", listUrl(acme, acmeRepo))).json().data;
    expect(list.map((d: { action: unknown }) => d.action)).toEqual([null, null]);
  });

  it("keeps a repository with deliveries connected", async () => {
    const { acme, acmeRepo, acmeSecret, acmePath } = await configured();
    await deliver(acmePath, acmeSecret, body(), "d-1");
    const res = await ctx.call("olivia", "DELETE", `/v1/workspaces/${acme}/repositories/${acmeRepo}`);
    expect(res.statusCode).toBe(409);
    expect(res.json().error.code).toBe("repository_has_events");
  });
});

describe("listing webhook deliveries", () => {
  it("pages newest first with a cursor", async () => {
    const { acme, acmeRepo, acmeSecret, acmePath } = await configured();
    for (let i = 1; i <= 5; i += 1) await deliver(acmePath, acmeSecret, body(), `d-${i}`);

    const seen: string[] = [];
    let cursor: string | null = null;
    do {
      const query: string = cursor === null ? "?limit=2" : `?limit=2&cursor=${cursor}`;
      const page = (await ctx.call("vera", "GET", listUrl(acme, acmeRepo, query))).json();
      seen.push(...page.data.map((d: { deliveryId: string }) => d.deliveryId));
      cursor = page.nextCursor;
    } while (cursor !== null);
    expect(seen).toEqual(["d-5", "d-4", "d-3", "d-2", "d-1"]);
  });

  it("refuses bad cursors and limits", async () => {
    const { acme, acmeRepo } = await configured();
    const bad = await ctx.call("olivia", "GET", listUrl(acme, acmeRepo, "?cursor=bm90LWEtY3Vyc29y"));
    expect(bad.statusCode).toBe(400);
    expect(bad.json().error.code).toBe("invalid_cursor");
    for (const q of ["?limit=0", "?limit=101", "?other=1"]) {
      expect((await ctx.call("olivia", "GET", listUrl(acme, acmeRepo, q))).statusCode).toBe(400);
    }
  });

  it("is only visible to members of the repository's workspace", async () => {
    const { acme, acmeRepo, globex } = await configured();
    expect((await ctx.call(null, "GET", listUrl(acme, acmeRepo))).statusCode).toBe(401);
    const outsider = await ctx.call("gabe", "GET", listUrl(acme, acmeRepo));
    expect(outsider.statusCode).toBe(404);
    expect(outsider.json().error.code).toBe("workspace_not_found");
    const crossed = await ctx.call("gabe", "GET", listUrl(globex, acmeRepo));
    expect(crossed.statusCode).toBe(404);
    expect(crossed.json().error.code).toBe("repository_not_found");
  });
});
