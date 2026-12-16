import { randomBytes } from "node:crypto";

/**
 * Minimal W3C Trace Context tracing (https://www.w3.org/TR/trace-context/).
 * Spans are handed to a sink when they end; the API and worker write them as
 * JSON lines so any log pipeline (or an OpenTelemetry collector reading
 * logs) can join them by trace ID. Attributes hold IDs, counts and outcomes
 * only, never payloads, tokens or secrets.
 */

export type AttributeValue = string | number | boolean;
export type Attributes = Record<string, AttributeValue>;

export interface TraceContext {
  traceId: string;
  spanId: string;
  sampled: boolean;
}

export interface FinishedSpan {
  traceId: string;
  spanId: string;
  parentSpanId: string | null;
  name: string;
  startTime: string;
  durationMs: number;
  status: "ok" | "error";
  attributes: Attributes;
}

export interface SpanSink {
  export(span: FinishedSpan): void;
}

const TRACEPARENT = /^00-([0-9a-f]{32})-([0-9a-f]{16})-([0-9a-f]{2})$/;
const ZERO_TRACE = "0".repeat(32);
const ZERO_SPAN = "0".repeat(16);
const MAX_ATTRIBUTE_TEXT = 200;

/**
 * Reads a `traceparent` header. Returns null for anything malformed, an
 * all-zero ID or a version other than 00, so an untrusted caller can only
 * join a trace, never break the API's own one.
 */
export function parseTraceparent(header: string | string[] | undefined): TraceContext | null {
  if (typeof header !== "string") return null;
  const match = TRACEPARENT.exec(header.trim());
  if (match === null) return null;
  const [, traceId, spanId, flags] = match as unknown as [string, string, string, string];
  if (traceId === ZERO_TRACE || spanId === ZERO_SPAN) return null;
  return { traceId, spanId, sampled: (Number.parseInt(flags, 16) & 1) === 1 };
}

export function formatTraceparent(context: TraceContext): string {
  return `00-${context.traceId}-${context.spanId}-${context.sampled ? "01" : "00"}`;
}

const newTraceId = () => randomBytes(16).toString("hex");
const newSpanId = () => randomBytes(8).toString("hex");

function cleanAttribute(value: AttributeValue): AttributeValue {
  if (typeof value !== "string") return value;
  const text = value.replace(/[\u0000-\u001f\u007f]+/g, " ");
  return text.length <= MAX_ATTRIBUTE_TEXT ? text : `${text.slice(0, MAX_ATTRIBUTE_TEXT - 1)}…`;
}

export class Span {
  readonly context: TraceContext;
  private readonly attributes: Attributes = {};
  private readonly startedAt: number;
  private readonly startTime: Date;
  private status: "ok" | "error" = "ok";
  private ended = false;

  constructor(
    private readonly tracer: Tracer,
    readonly name: string,
    readonly parentSpanId: string | null,
    traceId: string,
    sampled: boolean,
  ) {
    this.context = { traceId, spanId: newSpanId(), sampled };
    this.startTime = tracer.clock();
    this.startedAt = tracer.now();
  }

  setAttributes(attributes: Partial<Attributes>): this {
    for (const [key, value] of Object.entries(attributes)) {
      if (value !== undefined) this.attributes[key] = cleanAttribute(value);
    }
    return this;
  }

  /** Marks the span failed; only the error's class is kept (messages can carry data). */
  fail(error?: unknown): this {
    this.status = "error";
    if (error instanceof Error) this.attributes["error.type"] = error.name;
    return this;
  }

  /** Ends the span once; later calls do nothing. */
  end(): void {
    if (this.ended) return;
    this.ended = true;
    if (!this.context.sampled) return;
    this.tracer.sink.export({
      traceId: this.context.traceId,
      spanId: this.context.spanId,
      parentSpanId: this.parentSpanId,
      name: this.name,
      startTime: this.startTime.toISOString(),
      durationMs: Math.round((this.tracer.now() - this.startedAt) * 1000) / 1000,
      status: this.status,
      attributes: { ...this.attributes },
    });
  }
}

export interface TracerOptions {
  sink?: SpanSink;
  /** Wall clock for span start times. */
  clock?: () => Date;
  /** Monotonic milliseconds for durations. */
  now?: () => number;
}

export class Tracer {
  readonly sink: SpanSink;
  readonly clock: () => Date;
  readonly now: () => number;

  constructor(options: TracerOptions = {}) {
    this.sink = options.sink ?? new NoopSpanSink();
    this.clock = options.clock ?? (() => new Date());
    this.now = options.now ?? (() => performance.now());
  }

  /** A root span, or a child of `parent` (a span here or a remote context from `traceparent`). */
  startSpan(name: string, parent?: Span | TraceContext | null, attributes: Partial<Attributes> = {}): Span {
    const context = parent instanceof Span ? parent.context : parent ?? null;
    const span =
      context === null
        ? new Span(this, name, null, newTraceId(), true)
        : new Span(this, name, context.spanId, context.traceId, context.sampled);
    return span.setAttributes(attributes);
  }

  /** Runs `fn` inside a span that ends (failed if `fn` throws) when it settles. */
  async inSpan<T>(
    name: string,
    parent: Span | TraceContext | null | undefined,
    fn: (span: Span) => Promise<T>,
    attributes: Partial<Attributes> = {},
  ): Promise<T> {
    const span = this.startSpan(name, parent, attributes);
    try {
      return await fn(span);
    } catch (error) {
      span.fail(error);
      throw error;
    } finally {
      span.end();
    }
  }
}

export class NoopSpanSink implements SpanSink {
  export(): void {}
}

/** One JSON line per finished span. */
export class LogSpanSink implements SpanSink {
  constructor(private readonly write: (line: string) => void = (line) => process.stdout.write(`${line}\n`)) {}
  export(span: FinishedSpan): void {
    this.write(JSON.stringify({ msg: "span", ...span }));
  }
}

/** Keeps finished spans in memory; for tests. */
export class MemorySpanSink implements SpanSink {
  readonly spans: FinishedSpan[] = [];
  export(span: FinishedSpan): void {
    this.spans.push(span);
  }
  named(name: string): FinishedSpan[] {
    return this.spans.filter((s) => s.name === name);
  }
}

/** `TRACE_EXPORT=log` writes spans as JSON lines; anything else (default `none`) drops them. */
export function spanSinkFromEnv(value: string | undefined): SpanSink {
  if (value === undefined || value === "" || value === "none") return new NoopSpanSink();
  if (value === "log") return new LogSpanSink();
  throw new Error('TRACE_EXPORT must be "log" or "none"');
}
