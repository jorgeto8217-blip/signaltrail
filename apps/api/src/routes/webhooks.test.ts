import { afterEach, describe, expect, it } from "vitest";
import { setup } from "../test-support.js";
import { signPayload } from "../webhooks/signature.js";
import { MAX_WEBHOOK_BODY_BYTES } from "./webhooks.js";

let ctx = setup();
afterEach(async () => {
  await ctx.app.close();
  ctx = setup();
});

const DELIVERY = "6f1e2c3a-9b8d-11ef-8f00-1a2b3c4d5e6f";

/** A workspace with a connected repository and a webhook secret. */
async function configured() {
  const ids = await ctx.twoWorkspaces();
  const res = await ctx.call("marco", "POST", `/v1/workspaces/${ids.acme}/repositories/${ids.acmeRepo}/webhook-secret`);
  expect(res.statusCode).toBe(200);
  return { ...ids, secret: res.json().data.webhook.secret as string, path: res.json().data.webhook.path as string };
}

function payloadFor(fullName = "acme-demo/checkout", extra: object = {}) {
  return JSON.stringify({ action: "created", repository: { full_name: fullName }, ...extra });
}

function deliver(
  path: string,
  body: string | Buffer,
  headers: Record<string, string | undefined>,
) {
  const sent = Object.fromEntries(Object.entries(headers).filter(([, v]) => v !== undefined)) as Record<string, string>;
  return ctx.app.inject({ method: "POST", url: path, payload: body, headers: { "content-type": "application/json", ...sent } });
}

function signedHeaders(secret: string, body: string | Buffer, event = "deployment_status") {
  return { "x-github-event": event, "x-github-delivery": DELIVERY, "x-hub-signature-256": signPayload(secret, body) };
}

describe("webhook secrets", () => {
  it("lets maintainers set a secret that is shown once, and only its date afterwards", async () => {
    const { acme, acmeRepo, secret, path } = await configured();
    expect(secret).toMatch(/^whsec_[0-9a-f]{64}$/);
    expect(path).toBe(`/v1/webhooks/github/${acmeRepo}`);

    const read = await ctx.call("vera", "GET", `/v1/workspaces/${acme}/repositories/${acmeRepo}`);
    expect(read.json().data.webhook).toEqual({ configured: true, secretSetAt: expect.any(String), path });
    expect(read.body).not.toContain(secret);
    expect((await ctx.call("vera", "GET", `/v1/workspaces/${acme}/repositories`)).body).not.toContain("whsec_");
  });

  it("reports repositories without a secret as not configured", async () => {
    const { acme, acmeRepo } = await ctx.twoWorkspaces();
    const read = await ctx.call("olivia", "GET", `/v1/workspaces/${acme}/repositories/${acmeRepo}`);
    expect(read.json().data.webhook).toMatchObject({ configured: false, secretSetAt: null });
  });

  it("refuses viewers and other workspaces", async () => {
    const { acme, acmeRepo, globex, globexRepo } = await ctx.twoWorkspaces();
    const viewer = await ctx.call("vera", "POST", `/v1/workspaces/${acme}/repositories/${acmeRepo}/webhook-secret`);
    expect(viewer.statusCode).toBe(403);

    // Gabe owns globex but cannot reach acme's repository through either workspace.
    const outsider = await ctx.call("gabe", "POST", `/v1/workspaces/${acme}/repositories/${acmeRepo}/webhook-secret`);
    expect(outsider.statusCode).toBe(404);
    expect(outsider.json().error.code).toBe("workspace_not_found");
    const crossed = await ctx.call("gabe", "POST", `/v1/workspaces/${globex}/repositories/${acmeRepo}/webhook-secret`);
    expect(crossed.statusCode).toBe(404);
    expect(crossed.json().error.code).toBe("repository_not_found");

    const own = await ctx.call("gabe", "POST", `/v1/workspaces/${globex}/repositories/${globexRepo}/webhook-secret`);
    expect(own.statusCode).toBe(200);
  });

  it("stops accepting the old secret as soon as it is rotated", async () => {
    const { acme, acmeRepo, secret, path } = await configured();
    const body = payloadFor();
    expect((await deliver(path, body, signedHeaders(secret, body))).statusCode).toBe(202);

    const rotated = await ctx.call("olivia", "POST", `/v1/workspaces/${acme}/repositories/${acmeRepo}/webhook-secret`);
    const next = rotated.json().data.webhook.secret as string;
    expect(next).not.toBe(secret);
    expect((await deliver(path, body, signedHeaders(secret, body))).statusCode).toBe(401);
    // Same delivery ID and bytes as the first: already recorded.
    expect((await deliver(path, body, signedHeaders(next, body))).statusCode).toBe(200);
  });
});

describe("webhook receiver", () => {
  it("accepts a correctly signed delivery without an API token", async () => {
    const { acmeRepo, secret, path } = await configured();
    const body = payloadFor("ACME-Demo/Checkout");
    const res = await deliver(path, body, signedHeaders(secret, body));
    expect(res.statusCode).toBe(202);
    expect(res.json().data).toEqual({
      repositoryId: acmeRepo,
      event: "deployment_status",
      deliveryId: DELIVERY,
      status: "accepted",
      recordId: expect.stringMatching(/^dlv_[a-z0-9]{20}$/),
      receiveCount: 1,
    });
  });

  it("answers GitHub's ping", async () => {
    const { secret, path } = await configured();
    const body = payloadFor("acme-demo/checkout", { zen: "Keep it logically awesome.", hook_id: 1 });
    const res = await deliver(path, body, signedHeaders(secret, body, "ping"));
    expect(res.statusCode).toBe(200);
    expect(res.json().data.status).toBe("pong");
  });

  it("rejects a signature made with another secret", async () => {
    const { path } = await configured();
    const body = payloadFor();
    const res = await deliver(path, body, signedHeaders(`whsec_${"0".repeat(64)}`, body));
    expect(res.statusCode).toBe(401);
    expect(res.json().error).toEqual({
      code: "invalid_signature",
      message: "The webhook signature is missing or does not match.",
    });
  });

  it("rejects a body changed after signing", async () => {
    const { secret, path } = await configured();
    const signed = payloadFor();
    const tampered = payloadFor("acme-demo/checkout", { action: "deleted" });
    expect((await deliver(path, tampered, signedHeaders(secret, signed))).statusCode).toBe(401);
  });

  it("rejects missing and malformed signature headers", async () => {
    const { secret, path } = await configured();
    const body = payloadFor();
    const good = signedHeaders(secret, body);
    for (const signature of [undefined, "", good["x-hub-signature-256"].replace("sha256=", "sha1="), "sha256=abc"]) {
      const res = await deliver(path, body, { ...good, "x-hub-signature-256": signature });
      expect(res.statusCode).toBe(401);
    }
  });

  it("gives the same answer for unknown repositories and ones without a secret", async () => {
    // globex's repository has no secret; acme's secret does not open its hook.
    const { globexRepo, secret } = await configured();
    const body = payloadFor();
    const headers = signedHeaders(secret, body);
    const answers = await Promise.all(
      [`/v1/webhooks/github/${globexRepo}`, "/v1/webhooks/github/repo_unknown", "/v1/webhooks/github/not-an-id"].map(
        (p) => deliver(p, body, headers),
      ),
    );
    for (const res of answers) {
      expect(res.statusCode).toBe(401);
      expect(res.json().error.code).toBe("invalid_signature");
    }
  });

  it("checks the signature before looking at the event headers or the body", async () => {
    const { path } = await configured();
    const res = await deliver(path, "not json", { "x-hub-signature-256": `sha256=${"0".repeat(64)}` });
    expect(res.statusCode).toBe(401);
  });

  it("requires the event and delivery headers on signed requests", async () => {
    const { secret, path } = await configured();
    const body = payloadFor();
    const good = signedHeaders(secret, body);
    for (const [name, value] of [
      ["x-github-event", undefined],
      ["x-github-event", "Deployment Status"],
      ["x-github-delivery", undefined],
      ["x-github-delivery", "x".repeat(101)],
    ] as const) {
      const res = await deliver(path, body, { ...good, [name]: value });
      expect(res.statusCode).toBe(400);
      expect(res.json().error.code).toBe("invalid_webhook");
    }
  });

  it.each([["not json"], ["[1,2]"], ["null"], [""]])("rejects a signed body that is not a JSON object (%j)", async (body) => {
    const { secret, path } = await configured();
    const res = await deliver(path, body, signedHeaders(secret, body));
    expect(res.statusCode).toBe(400);
    expect(res.json().error.code).toBe("invalid_webhook");
  });

  it("refuses a signed payload for a different repository", async () => {
    const { secret, path } = await configured();
    for (const body of [payloadFor("globex/payments"), JSON.stringify({ action: "created" })]) {
      const res = await deliver(path, body, signedHeaders(secret, body));
      expect(res.statusCode).toBe(422);
      expect(res.json().error.code).toBe("repository_mismatch");
    }
  });

  it("only accepts JSON deliveries", async () => {
    const { secret, path } = await configured();
    const body = `payload=${encodeURIComponent(payloadFor())}`;
    const res = await ctx.app.inject({
      method: "POST",
      url: path,
      payload: body,
      headers: { ...signedHeaders(secret, body), "content-type": "application/x-www-form-urlencoded" },
    });
    expect(res.statusCode).toBe(415);
  });

  it("accepts payloads above the API's usual limit, up to the webhook limit", async () => {
    const { secret, path } = await configured();
    const big = payloadFor("acme-demo/checkout", { padding: "x".repeat(200 * 1024) });
    expect((await deliver(path, big, signedHeaders(secret, big))).statusCode).toBe(202);

    const tooBig = payloadFor("acme-demo/checkout", { padding: "x".repeat(MAX_WEBHOOK_BODY_BYTES) });
    expect((await deliver(path, tooBig, signedHeaders(secret, tooBig))).statusCode).toBe(413);
  });

  it("leaves JSON parsing unchanged for the rest of the API", async () => {
    const res = await ctx.call("olivia", "POST", "/v1/workspaces", { name: "Still JSON" });
    expect(res.statusCode).toBe(201);
  });
});
