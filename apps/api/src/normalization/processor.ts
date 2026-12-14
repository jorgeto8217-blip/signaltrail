import { canonicalEvent, eventFingerprint } from "../events/canonical.js";
import {
  DeliveryProcessingError,
  type DeliveryDecision,
  type DeliveryRecord,
  type PendingDelivery,
  type Store,
} from "../store/types.js";
import { normalizeGithubDelivery } from "./github.js";

export interface ProcessorOptions {
  /** Attempts before a delivery that keeps throwing is marked failed. */
  maxAttempts?: number;
  /** Delay before retry n (1-based); defaults to 2^n seconds, at most 5 minutes. */
  retryDelayMs?: (attempt: number) => number;
  clock?: () => Date;
}

export interface DrainSummary {
  processed: number;
  normalized: number;
  duplicate: number;
  ignored: number;
  failed: number;
  /** Attempts that threw and were scheduled for a retry. */
  retried: number;
}

const MAX_NOTE = 400;

function clip(note: string): string {
  return note.length <= MAX_NOTE ? note : `${note.slice(0, MAX_NOTE - 1)}…`;
}

/** What a stored GitHub delivery means for the timeline. */
export function decideDelivery(delivery: PendingDelivery): DeliveryDecision {
  const result = normalizeGithubDelivery(delivery);
  if (result.outcome !== "event") return { outcome: result.outcome, note: clip(result.note) };
  const event = canonicalEvent(result.event);
  return { outcome: "event", event, fingerprint: eventFingerprint(event) };
}

const defaultRetryDelay = (attempt: number) => Math.min(2 ** attempt * 1000, 5 * 60 * 1000);

/**
 * Settles one due delivery. Returns null when nothing is due. An attempt that
 * throws (a database error, say) stores nothing; it is counted and retried
 * later, and after `maxAttempts` the delivery is marked failed so it cannot
 * block the queue.
 */
export async function processOne(
  store: Store,
  options: ProcessorOptions = {},
): Promise<{ delivery: DeliveryRecord; retried: boolean } | null> {
  const now = (options.clock ?? (() => new Date()))();
  try {
    const delivery = await store.processNextDelivery(decideDelivery, now);
    return delivery === null ? null : { delivery, retried: false };
  } catch (error) {
    if (!(error instanceof DeliveryProcessingError)) throw error;
    const delivery = await store.recordProcessingError(error.recordId, {
      note: clip(error.message),
      now,
      maxAttempts: options.maxAttempts ?? 5,
      retryAfter: new Date(now.getTime() + (options.retryDelayMs ?? defaultRetryDelay)(error.previousAttempts + 1)),
    });
    if (delivery === null) return null;
    return { delivery, retried: delivery.processing.status === "pending" };
  }
}

/**
 * Settles due deliveries until none is left or `limit` attempts were made.
 * Deliveries waiting for a retry are not due, so a failing one cannot spin.
 */
export async function drainDeliveries(
  store: Store,
  options: ProcessorOptions & { limit?: number } = {},
): Promise<DrainSummary> {
  const summary: DrainSummary = { processed: 0, normalized: 0, duplicate: 0, ignored: 0, failed: 0, retried: 0 };
  const limit = options.limit ?? Number.POSITIVE_INFINITY;
  while (summary.processed + summary.retried < limit) {
    const result = await processOne(store, options);
    if (result === null) break;
    if (result.retried) {
      summary.retried += 1;
      continue;
    }
    summary.processed += 1;
    const status = result.delivery.processing.status;
    if (status !== "pending") summary[status] += 1;
  }
  return summary;
}

/**
 * Drains due deliveries, then waits `idleMs` before looking again, until
 * `signal` aborts. The database table is the queue, so a delivery accepted by
 * the receiver is never lost if the worker is down; it waits as pending.
 */
export async function runWorker(
  store: Store,
  options: ProcessorOptions & {
    idleMs?: number;
    signal: AbortSignal;
    onDrain?: (summary: DrainSummary) => void;
    /** More work for each round (the outbox relay); returns how many items it handled. */
    alsoRun?: () => Promise<number>;
  },
): Promise<void> {
  const idleMs = options.idleMs ?? 1000;
  while (!options.signal.aborted) {
    const summary = await drainDeliveries(store, { ...options, limit: 100 });
    if (summary.processed + summary.retried > 0) options.onDrain?.(summary);
    const extra = options.alsoRun === undefined ? 0 : await options.alsoRun();
    if (summary.processed + summary.retried + extra > 0) continue;
    await sleep(idleMs, options.signal);
  }
}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(done, ms);
    signal.addEventListener("abort", done, { once: true });
    function done() {
      clearTimeout(timer);
      signal.removeEventListener("abort", done);
      resolve();
    }
  });
}
