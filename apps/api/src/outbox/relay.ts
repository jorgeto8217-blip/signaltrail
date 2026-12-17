import type { Telemetry } from "../obs/telemetry.js";
import { formatTraceparent, type TraceContext } from "../obs/trace.js";
import type { OutboxMessageRecord, OutboxTopic, Store } from "../store/types.js";

/** What a publisher receives. `id` is stable across attempts: consumers dedupe by it. */
export interface OutboxEnvelope {
  id: string;
  workspaceId: string;
  topic: OutboxTopic;
  subjectId: string;
  payload: Record<string, unknown>;
  createdAt: string;
  attempt: number;
}

/** Hands a message to the queue or downstream system; throws when it was not accepted. */
export interface OutboxPublisher {
  readonly name: string;
  /** `trace` is the publish span, for publishers that can pass it on (HTTP sends `traceparent`). */
  publish(message: OutboxEnvelope, trace?: TraceContext): Promise<void>;
}

export interface RelayOptions {
  /** Publish attempts per message before it is marked failed (1–100). */
  maxAttempts?: number;
  /** Delay before retry after attempt n; defaults to 2^n seconds, at most 10 minutes. */
  retryDelayMs?: (attempt: number) => number;
  /** How long a claim holds; a relay that dies mid-publish frees its messages after this. */
  leaseMs?: number;
  /** Messages claimed per round. */
  batchSize?: number;
  clock?: () => Date;
  /** Spans (`outbox.relay`, `outbox.publish`) and outbox metrics; nothing is recorded without it. */
  telemetry?: Telemetry;
}

export interface RelaySummary {
  claimed: number;
  published: number;
  /** Publish errors that will be retried. */
  retried: number;
  /** Messages that ran out of attempts in this round. */
  failed: number;
  /** Results that could not be recorded because the claim had moved on (lease expired). */
  lost: number;
}

export const DEFAULT_OUTBOX_MAX_ATTEMPTS = 8;
export const DEFAULT_OUTBOX_LEASE_MS = 60_000;
const MAX_ERROR = 400;

export const defaultOutboxRetryDelay = (attempt: number) => Math.min(2 ** attempt * 1000, 10 * 60 * 1000);

export function toEnvelope(message: OutboxMessageRecord): OutboxEnvelope {
  return {
    id: message.id,
    workspaceId: message.workspaceId,
    topic: message.topic,
    subjectId: message.subjectId,
    payload: message.payload,
    createdAt: message.createdAt.toISOString(),
    attempt: message.attempts,
  };
}

function describe(error: unknown): string {
  const text = (error instanceof Error ? `${error.name}: ${error.message}` : String(error)).replace(/[\u0000-\u001f\u007f]+/g, " ").trim();
  const safe = text.length === 0 ? "publish failed" : text;
  return safe.length <= MAX_ERROR ? safe : `${safe.slice(0, MAX_ERROR - 1)}…`;
}

function resolveMaxAttempts(value: number | undefined): number {
  const max = value ?? DEFAULT_OUTBOX_MAX_ATTEMPTS;
  if (!Number.isInteger(max) || max < 1 || max > 100) throw new RangeError("maxAttempts must be an integer from 1 to 100");
  return max;
}

/**
 * One relay round: claims due messages, publishes them one by one in creation
 * order and records each result. A publish error puts the message back with
 * backoff until it has had `maxAttempts` attempts (counted since its last
 * requeue, see `JobRecovery`), then it is marked failed so
 * it cannot block the queue. Delivery is at least once: if the relay dies
 * after a publish but before recording it, the lease expires and the message
 * is published again with the same ID.
 */
export async function relayOnce(store: Store, publisher: OutboxPublisher, options: RelayOptions = {}): Promise<RelaySummary> {
  const clock = options.clock ?? (() => new Date());
  const maxAttempts = resolveMaxAttempts(options.maxAttempts);
  const retryDelay = options.retryDelayMs ?? defaultOutboxRetryDelay;
  const summary: RelaySummary = { claimed: 0, published: 0, retried: 0, failed: 0, lost: 0 };
  const claimed = await store.claimOutboxMessages({
    now: clock(),
    leaseMs: options.leaseMs ?? DEFAULT_OUTBOX_LEASE_MS,
    limit: options.batchSize ?? 50,
    maxAttempts,
  });
  summary.claimed = claimed.length;
  if (claimed.length === 0) return summary;

  const telemetry = options.telemetry;
  const round = telemetry?.tracer.startSpan("outbox.relay", null, { "outbox.claimed": claimed.length, "outbox.publisher": publisher.name });
  try {
    for (const message of claimed) {
      const span = telemetry?.tracer.startSpan("outbox.publish", round, {
        "outbox.message_id": message.id,
        "workspace.id": message.workspaceId,
        "outbox.topic": message.topic,
        "outbox.attempt": message.attempts,
      });
      const outcome = await publishOne(message, span?.context);
      telemetry?.metrics.outboxMessages.inc({ outcome });
      summary[outcome] += 1;
      if (span !== undefined) {
        span.setAttributes({ "outbox.outcome": outcome });
        if (outcome !== "published") span.fail();
        span.end();
      }
    }
  } catch (error) {
    round?.fail(error);
    throw error;
  } finally {
    round?.setAttributes({ "outbox.published": summary.published, "outbox.retried": summary.retried, "outbox.failed": summary.failed, "outbox.lost": summary.lost });
    round?.end();
  }
  return summary;

  async function publishOne(message: OutboxMessageRecord, trace: TraceContext | undefined): Promise<"published" | "retried" | "failed" | "lost"> {
    let error: unknown = null;
    try {
      await publisher.publish(toEnvelope(message), trace);
    } catch (caught) {
      error = caught ?? new Error("publish failed");
    }
    const now = clock();
    if (error === null) {
      const settled = await store.markOutboxPublished(message.id, message.attempts, now);
      return settled === null ? "lost" : "published";
    }
    const settled = await store.recordOutboxFailure(message.id, message.attempts, {
      error: describe(error),
      now,
      retryAt: new Date(now.getTime() + retryDelay(message.attempts - message.recovery.attemptBase)),
      maxAttempts,
    });
    if (settled === null) return "lost";
    return settled.status === "failed" ? "failed" : "retried";
  }
}

/** Relay rounds until nothing is due (messages waiting for a retry are not due) or `limit` messages were claimed. */
export async function drainOutbox(
  store: Store,
  publisher: OutboxPublisher,
  options: RelayOptions & { limit?: number } = {},
): Promise<RelaySummary> {
  const total: RelaySummary = { claimed: 0, published: 0, retried: 0, failed: 0, lost: 0 };
  const limit = options.limit ?? Number.POSITIVE_INFINITY;
  while (total.claimed < limit) {
    const round = await relayOnce(store, publisher, {
      ...options,
      batchSize: Math.min(options.batchSize ?? 50, limit - total.claimed),
    });
    if (round.claimed === 0) break;
    for (const key of Object.keys(total) as (keyof RelaySummary)[]) total[key] += round[key];
  }
  return total;
}

/** Writes each message as one JSON line; the default when no queue is configured. */
export class LogPublisher implements OutboxPublisher {
  readonly name = "log";
  constructor(private readonly write: (line: string) => void = (line) => process.stdout.write(`${line}\n`)) {}
  async publish(message: OutboxEnvelope): Promise<void> {
    this.write(JSON.stringify({ msg: "outbox message", ...message }));
  }
}

/**
 * POSTs each message as JSON to a consumer endpoint. Only a 2xx answer counts
 * as accepted; the message ID goes in `Idempotency-Key` so the consumer can
 * drop repeats.
 */
export class HttpPublisher implements OutboxPublisher {
  readonly name = "http";
  constructor(
    private readonly url: string,
    private readonly options: { timeoutMs?: number; token?: string; fetch?: typeof fetch } = {},
  ) {
    const parsed = new URL(url);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") throw new TypeError("the outbox URL must be http(s)");
  }

  async publish(message: OutboxEnvelope, trace?: TraceContext): Promise<void> {
    const headers: Record<string, string> = {
      "content-type": "application/json",
      "idempotency-key": message.id,
    };
    if (trace !== undefined) headers.traceparent = formatTraceparent(trace);
    if (this.options.token !== undefined) headers.authorization = `Bearer ${this.options.token}`;
    const response = await (this.options.fetch ?? fetch)(this.url, {
      method: "POST",
      headers,
      body: JSON.stringify(message),
      signal: AbortSignal.timeout(this.options.timeoutMs ?? 10_000),
      redirect: "error",
    });
    // Drain the body so the connection can be reused; its content is not needed.
    await response.arrayBuffer().catch(() => undefined);
    if (!response.ok) throw new Error(`consumer answered HTTP ${response.status}`);
  }
}
