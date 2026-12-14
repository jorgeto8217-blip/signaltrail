import { readFileSync } from "node:fs";
import type { NormalizedEvent } from "@signaltrail/contracts";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { setup } from "../test-support.js";

const fixture = JSON.parse(
  readFileSync(new URL("../../../../packages/contracts/fixtures/checkout-outage.json", import.meta.url), "utf8"),
) as { events: NormalizedEvent[] };

// Commits in the checkout-outage fixture.
const CHECKOUT_SHA = "3f9c2a7e1b4d8c06a5e2f7b9d1c3e4a6b8f0d2c1"; // PR 412 14:02:11, checks, deployment 88 14:15:30–14:18:45
const DOCS_SHA = "a1b2c3d4e5f60718293a4b5c6d7e8f9012345678"; // PR 57 14:05:40, deployment 7 14:14:00
const UNKNOWN_SHA = "0".repeat(40);

let ctx = setup();
let acme: string;
let globex: string;
let globexRepo: string;
let checkout: string;
let docs: string;
let url: string;

const base = { severity: "sev2", startedAt: "2026-03-10T14:23:10Z", lookbackMinutes: 15 };

beforeEach(async () => {
  ({ acme, globex, globexRepo } = await ctx.twoWorkspaces());
  const connect = async (name: string) =>
    (await ctx.call("olivia", "POST", `/v1/workspaces/${acme}/repositories`, { owner: "acme-demo", name })).json()
      .data.id as string;
  checkout = await connect("checkout-service");
  docs = await connect("storefront-docs");
  const events = structuredClone(fixture.events).map((e) => ({ ...e, workspaceId: acme }));
  expect((await ctx.call("marco", "POST", `/v1/workspaces/${acme}/events`, { events })).statusCode).toBe(200);
  url = `/v1/workspaces/${acme}/incidents`;
});

afterEach(async () => {
  await ctx.app.close();
  ctx = setup();
});

async function create(title: string, body: object = {}) {
  const res = await ctx.call("marco", "POST", url, { ...base, title, repositoryIds: [checkout, docs], ...body });
  expect(res.statusCode).toBe(201);
  return res.json().data as { id: string };
}

async function search(query: string, who = "vera") {
  const res = await ctx.call(who, "GET", `${url}?${query}`);
  expect(res.statusCode).toBe(200);
  return (res.json().data as { title: string }[]).map((i) => i.title);
}

describe("searching incidents by text", () => {
  beforeEach(async () => {
    await create("Checkout errors after payment-retry deploy", { summary: "5xx on /pay", startedAt: "2026-03-10T14:23:10Z" });
    await create("Search latency spike", { summary: "Slow CHECKOUT page renders", startedAt: "2026-03-09T10:00:00Z" });
    await create("Docs build broken", { startedAt: "2026-03-08T10:00:00Z" });
    await create("100% CPU on worker_pool", { startedAt: "2026-03-07T10:00:00Z" });
  });

  it("matches the title or the summary, ignoring case", async () => {
    expect(await search("q=checkout")).toEqual(["Checkout errors after payment-retry deploy", "Search latency spike"]);
    expect(await search("q=DOCS%20BUILD")).toEqual(["Docs build broken"]);
    expect(await search("q=%2Fpay")).toEqual(["Checkout errors after payment-retry deploy"]);
    expect(await search("q=nothing-like-this")).toEqual([]);
  });

  it("finds an incident by its exact ID only", async () => {
    const { id } = await create("Unrelated title");
    expect(await search(`q=${id}`)).toEqual(["Unrelated title"]);
    expect(await search(`q=${id.slice(0, -1)}`)).toEqual([]);
  });

  it("treats % and _ as plain characters", async () => {
    expect(await search("q=100%25")).toEqual(["100% CPU on worker_pool"]);
    expect(await search("q=worker_pool")).toEqual(["100% CPU on worker_pool"]);
    expect(await search("q=%25")).toEqual(["100% CPU on worker_pool"]);
    expect(await search("q=_")).toEqual(["100% CPU on worker_pool"]);
    expect(await search("q=r_p")).toEqual(["100% CPU on worker_pool"]);
    expect(await search("q=checkout%25")).toEqual([]);
  });

  it("trims the text and lists everything for a blank search", async () => {
    expect(await search("q=%20%20docs%20")).toEqual(["Docs build broken"]);
    expect(await search("q=%20%20")).toHaveLength(4);
    expect(await search("q=")).toHaveLength(4);
  });

  it("combines with the other filters and keeps the search across pages", async () => {
    await ctx.call("marco", "PATCH", `${url}/${(await create("Checkout timeouts", { startedAt: "2026-03-06T10:00:00Z" })).id}`, {
      version: 1,
      status: "resolved",
    });
    expect(await search("q=checkout&status=resolved")).toEqual(["Checkout timeouts"]);

    const first = await ctx.call("vera", "GET", `${url}?q=checkout&limit=2`);
    expect(first.json().data.map((i: { title: string }) => i.title)).toEqual([
      "Checkout errors after payment-retry deploy",
      "Search latency spike",
    ]);
    const next = await ctx.call("vera", "GET", `${url}?q=checkout&limit=2&cursor=${first.json().nextCursor}`);
    expect(next.json().data.map((i: { title: string }) => i.title)).toEqual(["Checkout timeouts"]);
    expect(next.json().nextCursor).toBeNull();
  });

  it("refuses text that is too long or holds control characters", async () => {
    const long = await ctx.call("vera", "GET", `${url}?q=${"a".repeat(101)}`);
    expect(long.statusCode).toBe(400);
    expect(long.json().error.code).toBe("invalid_request");
    expect(await search(`q=${"a".repeat(98)}%20%20%20`)).toEqual([]);
    const control = await ctx.call("vera", "GET", `${url}?q=a%00b`);
    expect(control.statusCode).toBe(400);
    expect((await ctx.call("vera", "GET", `${url}?q=a&q=b`)).statusCode).toBe(400);
  });

  it("never returns another workspace's incidents", async () => {
    const res = await ctx.call("gabe", "POST", `/v1/workspaces/${globex}/incidents`, {
      ...base,
      title: "Checkout errors at Globex",
      repositoryIds: [globexRepo],
    });
    expect(res.statusCode).toBe(201);
    expect(await search("q=globex")).toEqual([]);
    const outsider = await ctx.call("gabe", "GET", `${url}?q=checkout`);
    expect(outsider.statusCode).toBe(404);
  });
});

describe("searching incidents by commit", () => {
  it("finds incidents whose evidence window holds an event on that commit", async () => {
    await create("Both repositories"); // window 14:08:10 – open
    await create("Checkout only", { repositoryIds: [checkout] });
    await create("Docs, window after its deployment", { repositoryIds: [docs], lookbackMinutes: 0 });

    // Both start at the same time, so their order follows their random IDs.
    expect((await search(`commitSha=${CHECKOUT_SHA}`)).sort()).toEqual(["Both repositories", "Checkout only"]);
    // The docs commit's events (14:05:40, 14:14:00) are before the third incident's window.
    expect(await search(`commitSha=${DOCS_SHA}`)).toEqual(["Both repositories"]);
    expect(await search(`commitSha=${UNKNOWN_SHA}`)).toEqual([]);
  });

  it("counts an event exactly on the window's start", async () => {
    await create("Starts at the docs deployment", { repositoryIds: [docs], startedAt: "2026-03-10T14:14:00Z", lookbackMinutes: 0 });
    await create("Starts a second later", { repositoryIds: [docs], startedAt: "2026-03-10T14:14:01Z", lookbackMinutes: 0 });
    expect(await search(`commitSha=${DOCS_SHA}`)).toEqual(["Starts at the docs deployment"]);
  });

  it("follows the window when the lookback changes", async () => {
    const { id } = await create("Narrow window", { repositoryIds: [docs], lookbackMinutes: 0 });
    expect(await search(`commitSha=${DOCS_SHA}`)).toEqual([]);
    const widened = await ctx.call("marco", "PATCH", `${url}/${id}`, { version: 1, lookbackMinutes: 30 });
    expect(widened.statusCode).toBe(200);
    expect(await search(`commitSha=${DOCS_SHA}`)).toEqual(["Narrow window"]);
  });

  it("combines with the text search", async () => {
    await create("Checkout errors");
    await create("Payment errors", { repositoryIds: [checkout] });
    expect(await search(`commitSha=${CHECKOUT_SHA}&q=payment`)).toEqual(["Payment errors"]);
  });

  it("does not match events of another workspace", async () => {
    const res = await ctx.call("gabe", "POST", `/v1/workspaces/${globex}/incidents`, {
      ...base,
      title: "Globex incident",
      repositoryIds: [globexRepo],
    });
    expect(res.statusCode).toBe(201);
    const found = await ctx.call("gabe", "GET", `/v1/workspaces/${globex}/incidents?commitSha=${CHECKOUT_SHA}`);
    expect(found.statusCode).toBe(200);
    expect(found.json().data).toEqual([]);
  });

  it("accepts only a full lowercase SHA", async () => {
    for (const sha of [CHECKOUT_SHA.toUpperCase(), CHECKOUT_SHA.slice(0, 12), `${CHECKOUT_SHA}0`, "%25"]) {
      const res = await ctx.call("vera", "GET", `${url}?commitSha=${sha}`);
      expect(res.statusCode).toBe(400);
    }
  });
});
