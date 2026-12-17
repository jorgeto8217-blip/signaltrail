import { createHash } from "node:crypto";
import type { NormalizedEvent } from "@signaltrail/contracts";

/**
 * Deterministic synthetic history for benchmarks: the same seed and size give
 * byte-identical events (checked by `datasetDigest`), so two runs measure the
 * same work. Every event is a replayed fixture row, never real data.
 */

export const BENCH_FIXTURE = "bench-synthetic";
export const BENCH_REPOSITORIES = ["checkout-service", "payments-api", "storefront-web", "inventory-sync"] as const;
export const BENCH_OWNER = "bench-demo";
/** Start of the synthetic history; one commit lands every `COMMIT_SPACING_MS`. */
export const HISTORY_START = Date.parse("2026-03-01T00:00:00Z");
export const COMMIT_SPACING_MS = 3 * 60_000;

/** mulberry32: small, fast and good enough to spread synthetic data. */
export function prng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const iso = (ms: number) => new Date(ms).toISOString().replace(/\.\d{3}Z$/, "Z");

/**
 * `commits` merged pull requests, each followed by two check runs and an
 * in-progress + final deployment status; roughly one commit in twelve is
 * followed by an alert. About 5.1 events per commit.
 */
export function syntheticEvents(workspaceId: string, commits: number, seed: number): NormalizedEvent[] {
  const random = prng(seed);
  const events: NormalizedEvent[] = [];
  let row = 0;
  const provenance = (at: number) => ({
    deliveryId: `bench-${seed}-${String((row += 1)).padStart(7, "0")}`,
    receivedAt: iso(at + 1000),
    fixture: BENCH_FIXTURE,
  });
  for (let i = 0; i < commits; i += 1) {
    const repo = BENCH_REPOSITORIES[Math.floor(random() * BENCH_REPOSITORIES.length)]!;
    const repository = { owner: BENCH_OWNER, name: repo };
    const sha = createHash("sha1").update(`${seed}:${i}`).digest("hex");
    const merged = HISTORY_START + i * COMMIT_SPACING_MS;
    const common = { workspaceId, source: "replay" as const, repository };
    events.push({
      ...common,
      id: `evt_bench_pr_${i}`,
      sourceId: `pr-${i}`,
      kind: "pull_request.merged",
      occurredAt: iso(merged),
      commitSha: sha,
      data: { number: i + 1, title: `Synthetic change ${i}`, author: `bench-dev-${i % 17}`, baseBranch: "main" },
      provenance: provenance(merged),
    });
    for (const [n, name] of ["unit-tests", "integration"].entries()) {
      const at = merged + (n + 1) * 20_000;
      events.push({
        ...common,
        id: `evt_bench_check_${i}_${n}`,
        sourceId: `check-${i}-${n}`,
        kind: "check_run.completed",
        occurredAt: iso(at),
        commitSha: sha,
        data: { name, conclusion: random() < 0.08 ? "failure" : "success" },
        provenance: provenance(at),
      });
    }
    for (const [n, state] of (["in_progress", random() < 0.05 ? "failure" : "success"] as const).entries()) {
      const at = merged + 60_000 + n * 45_000;
      events.push({
        ...common,
        id: `evt_bench_deploy_${i}_${n}`,
        sourceId: `deploy-status-${i}-${n}`,
        kind: "deployment.status",
        occurredAt: iso(at),
        commitSha: sha,
        data: { deploymentId: `deployment-${i}`, environment: "production", state },
        provenance: provenance(at),
      });
    }
    if (random() < 1 / 12) {
      const at = merged + 150_000;
      events.push({
        ...common,
        id: `evt_bench_alert_${i}`,
        sourceId: `alert-${i}`,
        kind: "alert.triggered",
        occurredAt: iso(at),
        commitSha: null,
        data: { service: `${repo}-svc`, summary: "Synthetic error rate above threshold", severity: "high" },
        provenance: provenance(at),
      });
    }
  }
  return events;
}

/** SHA-256 of the events with the workspace ID blanked: equal digests mean equal data sets. */
export function datasetDigest(events: readonly NormalizedEvent[]): string {
  const hash = createHash("sha256");
  for (const event of events) hash.update(JSON.stringify({ ...event, workspaceId: "" })).update("\n");
  return hash.digest("hex");
}

/** Nearest-rank percentiles in milliseconds, rounded to 0.01 ms. */
export function summarize(samplesMs: readonly number[]) {
  const sorted = [...samplesMs].sort((a, b) => a - b);
  const rank = (p: number) => sorted[Math.max(0, Math.ceil((p / 100) * sorted.length) - 1)] ?? 0;
  const round = (n: number) => Math.round(n * 100) / 100;
  const total = sorted.reduce((sum, n) => sum + n, 0);
  return { n: sorted.length, p50: round(rank(50)), p95: round(rank(95)), max: round(rank(100)), totalMs: round(total) };
}
