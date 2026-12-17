import { performance } from "node:perf_hooks";
import { parseArgs } from "node:util";
import { PrismaClient } from "@prisma/client";
import { generateToken, hashToken } from "../auth/tokens.js";
import { newId } from "../ids.js";
import { drainDeliveries } from "../normalization/processor.js";
import { buildServer } from "../server.js";
import { MemoryStore } from "../store/memory.js";
import { PrismaStore } from "../store/prisma.js";
import type { Store } from "../store/types.js";
import { signPayload } from "../webhooks/signature.js";
import {
  BENCH_OWNER,
  BENCH_REPOSITORIES,
  COMMIT_SPACING_MS,
  datasetDigest,
  HISTORY_START,
  summarize,
  syntheticEvents,
} from "./synthetic.js";

/**
 * Reproducible API benchmark: builds the server in-process (no network),
 * loads a deterministic synthetic history through the public routes and times
 * ingest, redelivery, webhooks + worker, timeline paging, correlations,
 * investigations and search. Prints one JSON document.
 *
 *   pnpm --filter @signaltrail/api bench [--commits 2000] [--seed 1] [--rounds 20] [--webhooks 300]
 *
 * With BENCH_DATABASE_URL set it runs against PostgreSQL (migrated with
 * `db:deploy`) instead of the in-memory store, in a new workspace and with a
 * new benchmark user each run.
 */

const { values } = parseArgs({
  options: {
    commits: { type: "string", default: "2000" },
    seed: { type: "string", default: "1" },
    rounds: { type: "string", default: "20" },
    webhooks: { type: "string", default: "300" },
  },
});
const positive = (name: string, raw: string) => {
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 1) throw new Error(`--${name} must be a positive integer`);
  return n;
};
const commits = positive("commits", values.commits);
const seed = positive("seed", values.seed);
const rounds = positive("rounds", values.rounds);
const webhookCount = positive("webhooks", values.webhooks);

const databaseUrl = process.env.BENCH_DATABASE_URL;
const db = databaseUrl === undefined ? null : new PrismaClient({ datasources: { db: { url: databaseUrl } } });
const store: Store = db === null ? new MemoryStore() : new PrismaStore(db);
const app = buildServer({ logger: false, store });

const token = generateToken();
const userId = newId("usr");
if (store instanceof MemoryStore) {
  store.addUser({ id: userId, email: `${userId}@bench.example.test`, displayName: "Benchmark" }, hashToken(token));
} else if (db !== null) {
  await db.user.create({ data: { id: userId, email: `${userId}@bench.example.test`, displayName: "Benchmark" } });
  await db.apiToken.create({ data: { id: newId("tok"), userId, tokenHash: hashToken(token), label: "bench" } });
}

async function call(method: "GET" | "POST", url: string, payload?: object) {
  const started = performance.now();
  const res = await app.inject({
    method,
    url,
    headers: { authorization: `Bearer ${token}` },
    ...(payload === undefined ? {} : { payload }),
  });
  const ms = performance.now() - started;
  if (res.statusCode >= 300) throw new Error(`${method} ${url} → ${res.statusCode} ${res.body.slice(0, 300)}`);
  return { ms, body: res.json() as { data: any; nextCursor?: string | null; [key: string]: unknown } };
}

async function repeat(times: number, fn: () => Promise<number>) {
  const samples: number[] = [];
  for (let i = 0; i < times; i += 1) samples.push(await fn());
  return summarize(samples);
}

const ws = (await call("POST", "/v1/workspaces", { name: `Benchmark ${seed}-${commits}` })).body.data.id as string;
const base = `/v1/workspaces/${ws}`;
const repoIds: string[] = [];
for (const name of BENCH_REPOSITORIES) {
  repoIds.push((await call("POST", `${base}/repositories`, { owner: BENCH_OWNER, name })).body.data.id as string);
}

// 1. Replayed ingest in maximum-size batches, then the same batches again.
const events = syntheticEvents(ws, commits, seed);
const batches: (typeof events)[] = [];
for (let i = 0; i < events.length; i += 500) batches.push(events.slice(i, i + 500));
const ingestSamples: number[] = [];
for (const batch of batches) {
  const { ms, body } = await call("POST", `${base}/events`, { events: batch });
  if (body.data.created !== batch.length) throw new Error(`expected ${batch.length} created, got ${body.data.created}`);
  ingestSamples.push(ms);
}
const redeliverySamples: number[] = [];
for (const batch of batches) {
  const { ms, body } = await call("POST", `${base}/events`, { events: batch });
  if (body.data.duplicate !== batch.length) throw new Error(`expected ${batch.length} duplicates, got ${body.data.duplicate}`);
  redeliverySamples.push(ms);
}
const perSecond = (count: number, ms: number) => Math.round((count / ms) * 1000);
const ingest = { ...summarize(ingestSamples), eventsPerSecond: perSecond(events.length, summarize(ingestSamples).totalMs) };
const redelivery = {
  ...summarize(redeliverySamples),
  eventsPerSecond: perSecond(events.length, summarize(redeliverySamples).totalMs),
};

// 2. Signed webhooks for one repository, then one worker drain.
const secret = (await call("POST", `${base}/repositories/${repoIds[0]}/webhook-secret`)).body.data.webhook.secret as string;
const receiveSamples: number[] = [];
for (let i = 0; i < webhookCount; i += 1) {
  const body = JSON.stringify({
    action: "created",
    repository: { full_name: `${BENCH_OWNER}/${BENCH_REPOSITORIES[0]}`, name: BENCH_REPOSITORIES[0], owner: { login: BENCH_OWNER } },
    deployment_status: { id: 900_000 + i, state: "success", environment: "staging", created_at: "2026-03-01T00:00:00Z" },
    deployment: { id: 800_000 + i, sha: "0".repeat(39) + String(i % 10), environment: "staging" },
  });
  const started = performance.now();
  const res = await app.inject({
    method: "POST",
    url: `/v1/webhooks/github/${repoIds[0]}`,
    payload: body,
    headers: {
      "content-type": "application/json",
      "x-github-event": "deployment_status",
      "x-github-delivery": `bench-${seed}-${i}`,
      "x-hub-signature-256": signPayload(secret, body),
    },
  });
  receiveSamples.push(performance.now() - started);
  if (res.statusCode !== 202) throw new Error(`webhook ${i} → ${res.statusCode} ${res.body}`);
}
const drainStarted = performance.now();
const drained = await drainDeliveries(store, { retryDelayMs: () => 0 });
const drainMs = performance.now() - drainStarted;
if (drained.normalized !== webhookCount) throw new Error(`worker normalized ${JSON.stringify(drained)}`);

// 3. An incident near the end of the history: its window holds the last tenth of the commits.
const startedAt = new Date(HISTORY_START + Math.floor(commits * 0.9) * COMMIT_SPACING_MS).toISOString();
const incident = (
  await call("POST", `${base}/incidents`, {
    title: "Benchmark checkout errors",
    severity: "sev2",
    startedAt,
    lookbackMinutes: 60,
    repositoryIds: repoIds,
  })
).body.data;
const incidentUrl = `${base}/incidents/${incident.id}`;

let timelineEvents = 0;
const timelinePages: number[] = [];
let cursor: string | null = null;
do {
  const query: string = cursor === null ? "?limit=200" : `?limit=200&cursor=${encodeURIComponent(cursor)}`;
  const { ms, body } = await call("GET", `${incidentUrl}/timeline${query}`);
  timelinePages.push(ms);
  timelineEvents += (body.data as unknown[]).length;
  cursor = body.nextCursor ?? null;
} while (cursor !== null);

let correlationCount = 0;
const correlations = await repeat(rounds, async () => {
  const { ms, body } = await call("GET", `${incidentUrl}/correlations`);
  correlationCount = (body.data as unknown[]).length;
  return ms;
});
const investigationFirst = (await call("POST", `${incidentUrl}/investigations`, {})).ms;
const investigationReused = await repeat(rounds, async () => (await call("POST", `${incidentUrl}/investigations`, {})).ms);
const search = await repeat(rounds, async () => (await call("GET", `${base}/incidents?q=checkout`)).ms);
const eventPage = await repeat(rounds, async () => (await call("GET", `${base}/events?limit=200&kind=deployment.status`)).ms);

await app.close();
await db?.$disconnect();

console.log(
  JSON.stringify(
    {
      benchmark: "signaltrail-api",
      store: db === null ? "memory" : "postgresql",
      node: process.version,
      parameters: { commits, seed, rounds, webhooks: webhookCount },
      dataset: { events: events.length, batches: batches.length, digest: datasetDigest(events), timelineEvents, correlationCount },
      timingsMs: {
        ingestBatch: ingest,
        redeliveryBatch: redelivery,
        webhookReceive: summarize(receiveSamples),
        workerDrain: { deliveries: webhookCount, totalMs: Math.round(drainMs), perSecond: perSecond(webhookCount, drainMs) },
        timelinePage: summarize(timelinePages),
        correlations,
        investigationFirst: Math.round(investigationFirst * 100) / 100,
        investigationReused,
        incidentSearch: search,
        eventListPage: eventPage,
      },
    },
    null,
    2,
  ),
);
