import { NormalizedEventSchema } from "@signaltrail/contracts";
import { describe, expect, it } from "vitest";
import { normalizeGithubDelivery, type DeliveryInput } from "./github.js";
import { SHA, checkRunPayload, deploymentStatusPayload, pullRequestPayload } from "./test-payloads.js";

const receivedAt = new Date("2026-03-10T14:20:06.123Z");

function delivery(event: string, payload: unknown): DeliveryInput {
  const bytes = typeof payload === "string" ? payload : JSON.stringify(payload);
  return { id: "dlv_abc", workspaceId: "ws_acme", event, receivedAt, payload: Buffer.from(bytes) };
}

describe("normalizeGithubDelivery", () => {
  it("turns a created deployment status into a deployment.status event", () => {
    const result = normalizeGithubDelivery(delivery("deployment_status", deploymentStatusPayload()));
    expect(result).toEqual({
      outcome: "event",
      event: {
        id: "evt_gh_deploy_status_5001",
        workspaceId: "ws_acme",
        source: "github",
        sourceId: "deployment_status:5001",
        kind: "deployment.status",
        occurredAt: "2026-03-10T14:20:05.000Z",
        repository: { owner: "acme-demo", name: "checkout" },
        commitSha: SHA,
        data: { deploymentId: "77", environment: "production", state: "success" },
        provenance: { deliveryId: "dlv_abc", receivedAt: "2026-03-10T14:20:06.123Z" },
      },
    });
    if (result.outcome === "event") expect(NormalizedEventSchema.safeParse(result.event).success).toBe(true);
  });

  it("turns a completed check run into check_run.completed, converting the time to UTC", () => {
    const result = normalizeGithubDelivery(delivery("check_run", checkRunPayload()));
    expect(result.outcome).toBe("event");
    if (result.outcome !== "event") return;
    expect(result.event).toMatchObject({
      id: "evt_gh_check_9002",
      sourceId: "check_run:9002",
      kind: "check_run.completed",
      occurredAt: "2026-03-10T14:11:27.000Z",
      commitSha: SHA,
      data: {
        name: "payment-gateway-integration",
        conclusion: "failure",
        url: "https://github.com/acme-demo/checkout/runs/9002",
      },
    });
  });

  it("drops a check run link that is not an http(s) URL", () => {
    const result = normalizeGithubDelivery(delivery("check_run", checkRunPayload({ htmlUrl: "javascript:alert(1)" })));
    expect(result.outcome === "event" && result.event.data).toEqual({
      name: "payment-gateway-integration",
      conclusion: "failure",
    });
  });

  it("turns a merged pull request into pull_request.merged at its merge commit", () => {
    const result = normalizeGithubDelivery(delivery("pull_request", pullRequestPayload()));
    expect(result.outcome === "event" && result.event).toMatchObject({
      id: "evt_gh_pr_1412000001",
      sourceId: "pull_request:1412000001",
      kind: "pull_request.merged",
      occurredAt: "2026-03-10T14:02:11.000Z",
      commitSha: SHA,
      data: { number: 412, title: "Retry card authorization on gateway timeout", author: "demo-dev-ana", baseBranch: "main" },
    });
  });

  it("gives the same event for the same object whichever delivery carries it", () => {
    const a = normalizeGithubDelivery(delivery("check_run", checkRunPayload()));
    const b = normalizeGithubDelivery({ ...delivery("check_run", checkRunPayload()), id: "dlv_other" });
    expect(a.outcome === "event" && b.outcome === "event" && a.event.id === b.event.id).toBe(true);
  });

  it.each([
    ["push", { ref: "refs/heads/main" }, "push events are not part of the timeline"],
    ["pull_request", pullRequestPayload({ action: "opened", merged: false }), 'pull_request action "opened" is not recorded'],
    ["pull_request", pullRequestPayload({ merged: false }), "pull request was closed without merging"],
    ["check_run", checkRunPayload({ action: "created" }), 'check_run action "created" is not recorded'],
    ["check_run", checkRunPayload({ conclusion: "action_required" }), 'check_run conclusion "action_required" is not recorded'],
    ["deployment_status", deploymentStatusPayload({ state: "pending" }), 'deployment state "pending" is not recorded'],
  ])("ignores %s deliveries it does not record (%#)", (event, payload, note) => {
    expect(normalizeGithubDelivery(delivery(event, payload))).toEqual({ outcome: "ignored", note });
  });

  it.each([
    ["deployment_status", "{not json", "payload is not valid JSON"],
    ["deployment_status", { action: "created", repository: { name: "checkout", owner: { login: "acme-demo" } } }, "malformed deployment_status payload"],
    ["check_run", { ...checkRunPayload(), check_run: { ...checkRunPayload().check_run, head_sha: "abc" } }, "check_run.head_sha"],
    ["check_run", checkRunPayload({ conclusion: null }), "completed check run has no conclusion"],
    ["deployment_status", deploymentStatusPayload({ environment: "" }), "does not fit the event contract: data.environment"],
    ["deployment_status", deploymentStatusPayload({ fullName: "acme demo/checkout" }), "does not fit the event contract: repository.owner"],
  ])("fails %s payloads that cannot be normalized (%#)", (event, payload, note) => {
    const result = normalizeGithubDelivery(delivery(event, payload));
    expect(result.outcome).toBe("failed");
    expect(result.outcome === "failed" && result.note).toContain(note);
  });
});
