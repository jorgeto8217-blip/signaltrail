/**
 * In-process metrics rendered in the Prometheus text format (0.0.4). Every
 * label has a fixed list of allowed values, declared with the metric, so a
 * caller can never create new series: no workspace, repository or user IDs
 * appear in metrics (they would leak tenants and grow without bound).
 */

type LabelSpec = Record<string, readonly string[]>;
type LabelValues<L extends LabelSpec> = { [K in keyof L]: L[K][number] };

const NAME = /^[a-z_][a-z0-9_]*$/;

function labelKey(names: string[], labels: Record<string, string>): string {
  return names.map((n) => labels[n]).join("\u0000");
}

function renderLabels(names: string[], key: string, extra: [string, string][] = []): string {
  const values = key === "" && names.length === 0 ? [] : key.split("\u0000");
  const pairs: [string, string][] = [...names.map((n, i): [string, string] => [n, values[i]!]), ...extra];
  if (pairs.length === 0) return "";
  // Allowed values are plain identifiers, but escape anyway per the format.
  const escape = (v: string) => v.replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/\n/g, "\\n");
  return `{${pairs.map(([n, v]) => `${n}="${escape(v)}"`).join(",")}}`;
}

function formatNumber(value: number): string {
  if (value === Number.POSITIVE_INFINITY) return "+Inf";
  return Number.isInteger(value) ? String(value) : String(Math.round(value * 1e9) / 1e9);
}

abstract class Metric<L extends LabelSpec> {
  protected readonly labelNames: string[];

  constructor(
    readonly name: string,
    readonly help: string,
    protected readonly labels: L,
  ) {
    if (!NAME.test(name)) throw new Error(`invalid metric name ${name}`);
    this.labelNames = Object.keys(labels).sort();
    for (const label of this.labelNames) if (!NAME.test(label)) throw new Error(`invalid label name ${label}`);
  }

  protected key(values: LabelValues<L>): string {
    for (const label of this.labelNames) {
      const value = (values as Record<string, string>)[label];
      if (value === undefined || !this.labels[label]!.includes(value)) {
        throw new RangeError(`${this.name}: ${label}=${String(value)} is not an allowed value`);
      }
    }
    if (Object.keys(values).length !== this.labelNames.length) throw new RangeError(`${this.name}: unexpected label`);
    return labelKey(this.labelNames, values as Record<string, string>);
  }

  /** Adds an allowed value to a label declared with an open (string[]) list. */
  allowLabelValue(label: string, value: string): void {
    const allowed = this.labels[label] as string[] | undefined;
    if (allowed === undefined) throw new RangeError(`${this.name}: no label ${label}`);
    if (!allowed.includes(value)) allowed.push(value);
  }

  abstract render(): string[];
}

export class Counter<L extends LabelSpec> extends Metric<L> {
  private readonly values = new Map<string, number>();

  inc(labels: LabelValues<L>, by = 1): void {
    if (!Number.isFinite(by) || by < 0) throw new RangeError(`${this.name}: counters only go up`);
    if (by === 0) return;
    const key = this.key(labels);
    this.values.set(key, (this.values.get(key) ?? 0) + by);
  }

  get(labels: LabelValues<L>): number {
    return this.values.get(this.key(labels)) ?? 0;
  }

  render(): string[] {
    const lines = [`# HELP ${this.name} ${this.help}`, `# TYPE ${this.name} counter`];
    for (const key of [...this.values.keys()].sort()) {
      lines.push(`${this.name}${renderLabels(this.labelNames, key)} ${formatNumber(this.values.get(key)!)}`);
    }
    return lines;
  }
}

interface HistogramState {
  buckets: number[];
  sum: number;
  count: number;
}

export class Histogram<L extends LabelSpec> extends Metric<L> {
  private readonly values = new Map<string, HistogramState>();

  constructor(name: string, help: string, labels: L, readonly bounds: readonly number[]) {
    super(name, help, labels);
    if (bounds.length === 0 || bounds.some((b, i) => !Number.isFinite(b) || (i > 0 && b <= bounds[i - 1]!))) {
      throw new Error(`${name}: bucket bounds must be finite and increasing`);
    }
  }

  observe(labels: LabelValues<L>, value: number): void {
    if (!Number.isFinite(value) || value < 0) return;
    const key = this.key(labels);
    let state = this.values.get(key);
    if (state === undefined) {
      state = { buckets: this.bounds.map(() => 0), sum: 0, count: 0 };
      this.values.set(key, state);
    }
    for (const [i, bound] of this.bounds.entries()) if (value <= bound) state.buckets[i]! += 1;
    state.sum += value;
    state.count += 1;
  }

  count(labels: LabelValues<L>): number {
    return this.values.get(this.key(labels))?.count ?? 0;
  }

  render(): string[] {
    const lines = [`# HELP ${this.name} ${this.help}`, `# TYPE ${this.name} histogram`];
    for (const key of [...this.values.keys()].sort()) {
      const state = this.values.get(key)!;
      for (const [i, bound] of this.bounds.entries()) {
        lines.push(`${this.name}_bucket${renderLabels(this.labelNames, key, [["le", formatNumber(bound)]])} ${state.buckets[i]}`);
      }
      lines.push(`${this.name}_bucket${renderLabels(this.labelNames, key, [["le", "+Inf"]])} ${state.count}`);
      lines.push(`${this.name}_sum${renderLabels(this.labelNames, key)} ${formatNumber(state.sum)}`);
      lines.push(`${this.name}_count${renderLabels(this.labelNames, key)} ${state.count}`);
    }
    return lines;
  }
}

export const HTTP_METHODS = ["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE", "OPTIONS", "other"] as const;
export const STATUS_CLASSES = ["2xx", "3xx", "4xx", "5xx", "other"] as const;
/** GitHub events SignalTrail normalizes, plus everything else lumped together. */
export const WEBHOOK_EVENTS = ["pull_request", "check_run", "deployment_status", "ping", "other", "unknown"] as const;
export const WEBHOOK_OUTCOMES = [
  "accepted",
  "duplicate",
  "conflict",
  "pong",
  "invalid_signature",
  "invalid_webhook",
  "repository_mismatch",
  "error",
] as const;
export const EVENT_OUTCOMES = ["created", "duplicate", "conflict"] as const;
export const DELIVERY_OUTCOMES = ["normalized", "duplicate", "ignored", "failed", "retried"] as const;
export const OUTBOX_OUTCOMES = ["published", "retried", "failed", "lost"] as const;

const SECONDS = [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10] as const;

/** The metrics the API and worker record. */
export class Metrics {
  readonly httpRequests = new Histogram(
    "signaltrail_http_request_duration_seconds",
    "HTTP request duration by method, matched route pattern and status class.",
    { method: HTTP_METHODS, route: [] as string[], status: STATUS_CLASSES },
    SECONDS,
  );
  readonly webhookDeliveries = new Counter(
    "signaltrail_webhook_deliveries_total",
    "GitHub webhook requests by event and outcome.",
    { event: WEBHOOK_EVENTS, outcome: WEBHOOK_OUTCOMES },
  );
  readonly webhookBytes = new Counter(
    "signaltrail_webhook_received_bytes_total",
    "Bytes of signed webhook payloads stored or matched as redeliveries.",
    {},
  );
  readonly ingestedEvents = new Counter(
    "signaltrail_events_ingested_total",
    "Timeline events offered for storage by path (api replay or worker normalization) and outcome.",
    { path: ["api", "worker"], outcome: EVENT_OUTCOMES },
  );
  readonly ingestBatchSize = new Histogram(
    "signaltrail_ingest_batch_events",
    "Events per accepted replay request.",
    {},
    [1, 5, 10, 25, 50, 100, 250, 500],
  );
  readonly deliveriesProcessed = new Counter(
    "signaltrail_deliveries_processed_total",
    "Webhook delivery processing attempts by outcome.",
    { outcome: DELIVERY_OUTCOMES },
  );
  readonly deliveryLag = new Histogram(
    "signaltrail_delivery_processing_lag_seconds",
    "Time from first receipt of a delivery to its settled processing.",
    {},
    [0.1, 0.5, 1, 5, 15, 60, 300, 900, 3600],
  );
  readonly outboxMessages = new Counter(
    "signaltrail_outbox_messages_total",
    "Outbox publish attempts by outcome.",
    { outcome: OUTBOX_OUTCOMES },
  );

  /** Route patterns are registered by the server, so they become the allowed `route` values. */
  allowRoutes(patterns: Iterable<string>): void {
    for (const pattern of patterns) this.httpRequests.allowLabelValue("route", pattern);
    this.httpRequests.allowLabelValue("route", "unmatched");
  }

  render(): string {
    const metrics: Metric<LabelSpec>[] = [
      this.httpRequests,
      this.webhookDeliveries,
      this.webhookBytes,
      this.ingestedEvents,
      this.ingestBatchSize,
      this.deliveriesProcessed,
      this.deliveryLag,
      this.outboxMessages,
    ];
    return `${metrics.flatMap((m) => m.render()).join("\n")}\n`;
  }
}

export function webhookEventLabel(event: string | undefined): (typeof WEBHOOK_EVENTS)[number] {
  if (event === undefined) return "unknown";
  return (WEBHOOK_EVENTS as readonly string[]).includes(event) && event !== "unknown" && event !== "other"
    ? (event as (typeof WEBHOOK_EVENTS)[number])
    : "other";
}

export function statusClass(status: number): (typeof STATUS_CLASSES)[number] {
  if (status >= 200 && status < 600) return `${Math.floor(status / 100)}xx` as (typeof STATUS_CLASSES)[number];
  return "other";
}

export function methodLabel(method: string): (typeof HTTP_METHODS)[number] {
  return (HTTP_METHODS as readonly string[]).includes(method) && method !== "other"
    ? (method as (typeof HTTP_METHODS)[number])
    : "other";
}
