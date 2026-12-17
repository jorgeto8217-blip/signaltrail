import { describe, expect, it } from "vitest";
import { Counter, Histogram, Metrics, methodLabel, statusClass, webhookEventLabel } from "./metrics.js";

describe("metrics", () => {
  it("renders counters in the Prometheus text format, sorted by labels", () => {
    const counter = new Counter("demo_total", "Demo counter.", { outcome: ["b", "a"] });
    counter.inc({ outcome: "b" }, 2);
    counter.inc({ outcome: "a" });
    counter.inc({ outcome: "a" }, 0);
    expect(counter.render()).toEqual([
      "# HELP demo_total Demo counter.",
      "# TYPE demo_total counter",
      'demo_total{outcome="a"} 1',
      'demo_total{outcome="b"} 2',
    ]);
  });

  it("refuses label values that were not declared, so no new series can appear", () => {
    const counter = new Counter("demo_total", "Demo.", { outcome: ["ok"] });
    expect(() => counter.inc({ outcome: "ws_acme" as "ok" })).toThrow(RangeError);
    expect(() => counter.inc({ outcome: "ok", extra: "x" } as { outcome: "ok" })).toThrow(RangeError);
    expect(() => counter.inc({ outcome: "ok" }, -1)).toThrow(RangeError);
    expect(counter.render()).toHaveLength(2);
  });

  it("renders cumulative histogram buckets with sum and count", () => {
    const histogram = new Histogram("demo_seconds", "Demo histogram.", {}, [0.1, 1]);
    histogram.observe({}, 0.05);
    histogram.observe({}, 0.5);
    histogram.observe({}, 3);
    histogram.observe({}, Number.NaN);
    expect(histogram.render()).toEqual([
      "# HELP demo_seconds Demo histogram.",
      "# TYPE demo_seconds histogram",
      'demo_seconds_bucket{le="0.1"} 1',
      'demo_seconds_bucket{le="1"} 2',
      'demo_seconds_bucket{le="+Inf"} 3',
      "demo_seconds_sum 3.55",
      "demo_seconds_count 3",
    ]);
    expect(() => new Histogram("bad", "Bad.", {}, [1, 1])).toThrow();
  });

  it("only accepts registered route patterns as route labels", () => {
    const metrics = new Metrics();
    expect(() => metrics.httpRequests.observe({ method: "GET", route: "/v1/workspaces/:workspaceId", status: "2xx" }, 0.01)).toThrow();
    metrics.allowRoutes(["/v1/workspaces/:workspaceId"]);
    metrics.httpRequests.observe({ method: "GET", route: "/v1/workspaces/:workspaceId", status: "2xx" }, 0.01);
    metrics.httpRequests.observe({ method: "GET", route: "unmatched", status: "4xx" }, 0.01);
    expect(metrics.render()).toContain('signaltrail_http_request_duration_seconds_count{method="GET",route="/v1/workspaces/:workspaceId",status="2xx"} 1');
  });

  it("maps free-form values to bounded labels", () => {
    expect(webhookEventLabel("deployment_status")).toBe("deployment_status");
    expect(webhookEventLabel("issues")).toBe("other");
    expect(webhookEventLabel("unknown")).toBe("other");
    expect(webhookEventLabel(undefined)).toBe("unknown");
    expect(statusClass(204)).toBe("2xx");
    expect(statusClass(503)).toBe("5xx");
    expect(statusClass(99)).toBe("other");
    expect(methodLabel("PATCH")).toBe("PATCH");
    expect(methodLabel("PROPFIND")).toBe("other");
  });
});
