import { describe, expect, it } from "vitest";
import { formatTraceparent, LogSpanSink, MemorySpanSink, parseTraceparent, spanSinkFromEnv, Tracer } from "./trace.js";

const TRACE = "4bf92f3577b34da6a3ce929d0e0e4736";
const PARENT = "00f067aa0ba902b7";

describe("traceparent", () => {
  it("round-trips a valid header and reads the sampled flag", () => {
    expect(parseTraceparent(`00-${TRACE}-${PARENT}-01`)).toEqual({ traceId: TRACE, spanId: PARENT, sampled: true });
    expect(parseTraceparent(`00-${TRACE}-${PARENT}-00`)?.sampled).toBe(false);
    expect(formatTraceparent({ traceId: TRACE, spanId: PARENT, sampled: true })).toBe(`00-${TRACE}-${PARENT}-01`);
  });

  it.each([
    undefined,
    "",
    "garbage",
    `01-${TRACE}-${PARENT}-01`,
    `00-${TRACE.toUpperCase()}-${PARENT}-01`,
    `00-${"0".repeat(32)}-${PARENT}-01`,
    `00-${TRACE}-${"0".repeat(16)}-01`,
    `00-${TRACE}-${PARENT}-01-extra`,
  ])("ignores %j", (header) => {
    expect(parseTraceparent(header)).toBeNull();
  });

  it("ignores repeated headers", () => {
    expect(parseTraceparent([`00-${TRACE}-${PARENT}-01`, `00-${TRACE}-${PARENT}-01`])).toBeNull();
  });
});

describe("tracer", () => {
  it("starts new traces, joins remote ones and nests children", () => {
    const sink = new MemorySpanSink();
    const tracer = new Tracer({ sink });
    const root = tracer.startSpan("root");
    const child = tracer.startSpan("child", root);
    const remote = tracer.startSpan("remote", { traceId: TRACE, spanId: PARENT, sampled: true });
    child.end();
    root.end();
    remote.end();
    remote.end();

    expect(root.context.traceId).toMatch(/^[0-9a-f]{32}$/);
    expect(root.context.spanId).toMatch(/^[0-9a-f]{16}$/);
    expect(sink.named("child")[0]).toMatchObject({ traceId: root.context.traceId, parentSpanId: root.context.spanId });
    expect(sink.named("root")[0]?.parentSpanId).toBeNull();
    expect(sink.named("remote")).toHaveLength(1);
    expect(sink.named("remote")[0]).toMatchObject({ traceId: TRACE, parentSpanId: PARENT });
  });

  it("does not export spans of an unsampled trace", () => {
    const sink = new MemorySpanSink();
    const tracer = new Tracer({ sink });
    const span = tracer.startSpan("quiet", { traceId: TRACE, spanId: PARENT, sampled: false });
    tracer.startSpan("child", span).end();
    span.end();
    expect(sink.spans).toEqual([]);
  });

  it("times spans and keeps only the error class of a failure", async () => {
    const sink = new MemorySpanSink();
    let ms = 100;
    const tracer = new Tracer({ sink, now: () => ms, clock: () => new Date("2026-12-16T10:00:00Z") });
    await expect(
      tracer.inSpan("work", null, async () => {
        ms += 12.5;
        throw new TypeError("secret payload text");
      }),
    ).rejects.toThrow(TypeError);
    expect(sink.spans[0]).toEqual({
      traceId: expect.any(String),
      spanId: expect.any(String),
      parentSpanId: null,
      name: "work",
      startTime: "2026-12-16T10:00:00.000Z",
      durationMs: 12.5,
      status: "error",
      attributes: { "error.type": "TypeError" },
    });
    expect(JSON.stringify(sink.spans)).not.toContain("secret payload");
  });

  it("strips control characters and clips long text attributes", () => {
    const sink = new MemorySpanSink();
    const span = new Tracer({ sink }).startSpan("a", null, { note: "line\nbreak", long: "x".repeat(500), n: 3 });
    span.end();
    const attributes = sink.spans[0]!.attributes;
    expect(attributes.note).toBe("line break");
    expect(String(attributes.long)).toHaveLength(200);
    expect(attributes.n).toBe(3);
  });

  it("writes spans as JSON lines and reads TRACE_EXPORT", () => {
    const lines: string[] = [];
    new Tracer({ sink: new LogSpanSink((l) => lines.push(l)) }).startSpan("logged").end();
    expect(JSON.parse(lines[0]!)).toMatchObject({ msg: "span", name: "logged", status: "ok" });
    expect(spanSinkFromEnv(undefined).constructor.name).toBe("NoopSpanSink");
    expect(spanSinkFromEnv("log")).toBeInstanceOf(LogSpanSink);
    expect(() => spanSinkFromEnv("otlp")).toThrow("TRACE_EXPORT");
  });
});
