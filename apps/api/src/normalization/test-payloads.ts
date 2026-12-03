/**
 * Minimal synthetic GitHub webhook payloads for tests: only the fields
 * SignalTrail reads, shaped like GitHub's documented payloads.
 */

export const SHA = "3f9c2a7e1b4d8c06a5e2f7b9d1c3e4a6b8f0d2c1";

const repository = (fullName: string) => {
  const [owner, name] = fullName.split("/") as [string, string];
  return { full_name: fullName, name, owner: { login: owner } };
};

export function deploymentStatusPayload(
  overrides: { fullName?: string; statusId?: number; state?: string; action?: string; environment?: string } = {},
) {
  return {
    action: overrides.action ?? "created",
    repository: repository(overrides.fullName ?? "acme-demo/checkout"),
    deployment_status: {
      id: overrides.statusId ?? 5001,
      state: overrides.state ?? "success",
      environment: overrides.environment ?? "production",
      created_at: "2026-03-10T14:20:05Z",
    },
    deployment: { id: 77, sha: SHA, environment: "production" },
  };
}

export function checkRunPayload(
  overrides: { fullName?: string; runId?: number; conclusion?: string | null; action?: string; htmlUrl?: string } = {},
) {
  return {
    action: overrides.action ?? "completed",
    repository: repository(overrides.fullName ?? "acme-demo/checkout"),
    check_run: {
      id: overrides.runId ?? 9002,
      name: "payment-gateway-integration",
      head_sha: SHA,
      conclusion: overrides.conclusion === undefined ? "failure" : overrides.conclusion,
      completed_at: "2026-03-10T15:11:27+01:00",
      html_url: overrides.htmlUrl ?? "https://github.com/acme-demo/checkout/runs/9002",
    },
  };
}

export function pullRequestPayload(
  overrides: { fullName?: string; prId?: number; merged?: boolean; action?: string } = {},
) {
  const merged = overrides.merged ?? true;
  return {
    action: overrides.action ?? "closed",
    repository: repository(overrides.fullName ?? "acme-demo/checkout"),
    pull_request: {
      id: overrides.prId ?? 1_412_000_001,
      number: 412,
      title: "Retry card authorization on gateway timeout",
      merged,
      merged_at: merged ? "2026-03-10T14:02:11.000Z" : null,
      merge_commit_sha: merged ? SHA : null,
      user: { login: "demo-dev-ana" },
      base: { ref: "main" },
    },
  };
}
