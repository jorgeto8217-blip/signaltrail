// The same synthetic outage the API seed loads.
import outage from "../../../packages/contracts/fixtures/checkout-outage.json";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ReactNode } from "react";

vi.mock("next/link", () => ({
  default: ({ href, children, ...rest }: { href: string; children: ReactNode }) => (
    <a href={href} {...rest}>
      {children}
    </a>
  ),
}));
vi.mock("next/navigation", () => ({
  notFound: () => {
    throw new Error("NEXT_NOT_FOUND");
  },
}));
vi.mock("../lib/api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../lib/api")>();
  return {
    ...actual,
    listWorkspaces: vi.fn(),
    getWorkspace: vi.fn(),
    listRepositories: vi.fn(),
    listIncidents: vi.fn(),
    getIncident: vi.fn(),
    getTimeline: vi.fn(),
    getCorrelations: vi.fn(),
  };
});

import * as api from "../lib/api";
import type { CorrelationsAnswer, Incident, TimelineEvent, Workspace } from "../lib/api";
import HomePage from "../app/page";
import NotFound from "../app/not-found";
import IncidentsPage from "../app/workspaces/[workspaceId]/incidents/page";
import EvidencePage from "../app/workspaces/[workspaceId]/incidents/[incidentId]/page";
import { axeProblems, keyboardProblems, renderDocument } from "./audit";

const mocked = vi.mocked(api);

const workspace: Workspace = { id: "ws_demo", name: "Demo", role: "maintainer", createdAt: "2026-03-01T00:00:00.000Z" };
const repositories = [
  { id: "repo_demo_checkout", fullName: "acme-demo/checkout-service" },
  { id: "repo_demo_docs", fullName: "acme-demo/storefront-docs" },
];
const repoIdByName = new Map(repositories.map((r) => [r.fullName.split("/")[1], r.id]));
const events = outage.events.map(
  (e) =>
    ({
      ...e,
      repositoryId: repoIdByName.get(e.repository.name)!,
      recordedAt: e.provenance.receivedAt,
    }) as TimelineEvent,
);
const SHA = "3f9c2a7e1b4d8c06a5e2f7b9d1c3e4a6b8f0d2c1";
const window = { from: "2026-03-10T13:20:00.000Z", to: null };
const incident: Incident = {
  id: "inc_demo_checkout_outage",
  title: "Checkout errors after payment deploy",
  summary: "Card payments fail with 5xx.",
  severity: "sev2",
  status: "open",
  startedAt: "2026-03-10T14:20:00.000Z",
  mitigatedAt: null,
  resolvedAt: null,
  lookbackMinutes: 60,
  repositoryIds: repositories.map((r) => r.id),
  evidenceWindow: window,
  createdAt: "2026-03-10T14:30:00.000Z",
  updatedAt: "2026-03-10T14:30:00.000Z",
  version: 2,
};
const deployment = {
  deploymentId: "deployment-88",
  environment: "production",
  latestState: "success",
  firstStatusAt: "2026-03-10T14:15:30.000Z",
  lastStatusAt: "2026-03-10T14:18:45.000Z",
  statusEventIds: ["evt_deploy_88_in_progress", "evt_deploy_88_success"],
  adverse: false,
};
const correlations: CorrelationsAnswer = {
  data: [
    {
      rule: "exact_sha",
      ruleVersion: 1,
      strength: "exact_commit",
      repositoryId: "repo_demo_checkout",
      commitSha: SHA,
      deployment,
      matches: [],
      sameCommitOutsideWindow: 0,
      matchesTruncated: false,
      // The last one is on another page of the timeline: it must not become a dead in-page link.
      evidenceIds: ["evt_deploy_88_success", "evt_pr_412_merged", "evt_check_9002_integration", "evt_on_other_page"],
      explanation: "Deployment deployment-88 shipped the same commit as PR #412.",
    },
    {
      rule: "time_window",
      ruleVersion: 1,
      strength: "time_only",
      repositoryId: "repo_demo_checkout",
      commitSha: SHA,
      deployment,
      parameters: { proximityMinutes: 60 },
      secondsBeforeStart: 270,
      followingAlerts: [],
      alertsTruncated: 0,
      evidenceIds: ["evt_deploy_88_success", "evt_alert_checkout_5xx"],
      explanation: "Deployment deployment-88 finished 4 minutes before the start; only close in time.",
    },
  ],
  rules: [],
  caveat: "Correlations show what happened together, not what caused what.",
  truncated: true,
  incident: { id: incident.id, version: 2, repositoryIds: incident.repositoryIds, evidenceWindow: window },
};

const params = <T,>(value: T) => Promise.resolve(value);
const incidentsPage = (query: Record<string, string> = {}) =>
  IncidentsPage({ params: params({ workspaceId: "ws_demo" }), searchParams: params(query) });
const evidencePage = (query: Record<string, string> = {}) =>
  EvidencePage({
    params: params({ workspaceId: "ws_demo", incidentId: incident.id }),
    searchParams: params(query),
  });

async function expectAccessible(page: ReactNode) {
  const dom = renderDocument(page);
  expect(await axeProblems(dom)).toEqual([]);
  expect(keyboardProblems(dom)).toEqual([]);
  return dom.window.document;
}

beforeEach(() => {
  vi.resetAllMocks();
  mocked.listWorkspaces.mockResolvedValue([workspace]);
  mocked.getWorkspace.mockResolvedValue(workspace);
  mocked.listRepositories.mockResolvedValue(repositories);
  mocked.listIncidents.mockResolvedValue({ data: [incident], nextCursor: "c2" });
  mocked.getIncident.mockResolvedValue(incident);
  mocked.getTimeline.mockResolvedValue({
    data: events,
    nextCursor: "next",
    incident: { id: incident.id, version: 2, repositoryIds: incident.repositoryIds, evidenceWindow: window },
  });
  mocked.getCorrelations.mockResolvedValue(correlations);
});

describe("home page", () => {
  it("is accessible with workspaces", async () => {
    const document = await expectAccessible(await HomePage());
    expect(document.querySelector("h1")?.textContent).toBe("SignalTrail");
  });

  it("is accessible without workspaces", async () => {
    mocked.listWorkspaces.mockResolvedValue([]);
    await expectAccessible(await HomePage());
  });

  it("announces an unreachable API", async () => {
    mocked.listWorkspaces.mockRejectedValue(new api.ApiUnavailableError("The SignalTrail API did not answer."));
    const document = await expectAccessible(await HomePage());
    expect(document.querySelector('[role="alert"]')?.textContent).toContain("did not answer");
  });
});

describe("incident list", () => {
  it("is accessible with search results and both page links", async () => {
    const document = await expectAccessible(await incidentsPage({ q: "checkout", cursor: "c1", status: "open" }));
    const search = document.querySelector('form[role="search"]')!;
    expect(search.getAttribute("aria-label")).toBe("Search incidents");
    // Each field keeps its value, so a keyboard user can refine the search.
    expect(search.querySelector<HTMLInputElement>('input[name="q"]')?.value).toBe("checkout");
    const pager = document.querySelector('nav[aria-label="Incident pages"]')!;
    expect([...pager.querySelectorAll("a")].map((a) => a.textContent)).toEqual([
      "Newest incidents",
      "Older incidents",
    ]);
    expect(document.querySelector('[aria-current="page"]')?.textContent).toBe("Demo");
  });

  it("announces an empty search as a status", async () => {
    mocked.listIncidents.mockResolvedValue({ data: [], nextCursor: null });
    const document = await expectAccessible(await incidentsPage({ commit: SHA }));
    expect(document.querySelector('[role="status"]')?.textContent).toBe("No incidents match this search.");
    expect(document.querySelector("nav.pager")).toBeNull();
  });

  it("announces an outdated page link", async () => {
    mocked.listIncidents.mockRejectedValue(new api.ApiError(400, "invalid_cursor", "bad cursor"));
    const document = await expectAccessible(await incidentsPage({ cursor: "stale" }));
    expect(document.querySelector('[role="status"]')?.textContent).toContain("no longer valid");
  });
});

describe("evidence page", () => {
  it("is accessible with a timeline, the start divider and correlations", async () => {
    const document = await expectAccessible(await evidencePage({ v: "1" }));
    expect(document.querySelectorAll("tbody tr[id]")).toHaveLength(events.length);
    expect(document.querySelector("tr.start-divider")?.textContent).toContain("Incident started");
    expect(document.querySelector('form[aria-label="Filter evidence"]')).not.toBeNull();
    // The version-change notice is announced.
    expect([...document.querySelectorAll('[role="status"]')].map((n) => n.textContent).join(" ")).toContain(
      "changed while you were paging",
    );
    expect(document.querySelector('nav[aria-label="Evidence pages"] a')?.textContent).toBe("Later evidence");
  });

  it("links only cited evidence shown on this page", async () => {
    const document = await expectAccessible(await evidencePage());
    const cited = [...document.querySelectorAll<HTMLAnchorElement>("ul.correlations a.mono[href^='#']")];
    expect(cited.map((a) => a.getAttribute("href"))).not.toContain("#evt_on_other_page");
    expect(cited.length).toBeGreaterThan(0);
    expect(document.querySelector("ul.correlations")?.textContent).toContain("evt_on_other_page (not on this page)");
  });

  it("gives every short commit SHA a keyboard-reachable full SHA", async () => {
    const document = await expectAccessible(await evidencePage());
    const links = [...document.querySelectorAll<HTMLAnchorElement>('a[href*="commit="]')];
    expect(links.length).toBeGreaterThan(0);
    for (const link of links) {
      const sha = new URL(link.href, "http://x").searchParams.get("commit")!;
      expect(sha).toMatch(/^[0-9a-f]{40}$/);
      expect(link.getAttribute("href")).toBe(`/workspaces/ws_demo/incidents?commit=${sha}`);
      expect(link.textContent).toContain(sha);
    }
  });

  it("stays accessible when correlations fail and the filtered timeline is empty", async () => {
    mocked.getCorrelations.mockRejectedValue(new Error("down"));
    mocked.getTimeline.mockResolvedValue({
      data: [],
      nextCursor: null,
      incident: { id: incident.id, version: 2, repositoryIds: incident.repositoryIds, evidenceWindow: window },
    });
    const document = await expectAccessible(await evidencePage({ kind: "alert.triggered" }));
    const statuses = [...document.querySelectorAll('[role="status"]')].map((n) => n.textContent);
    expect(statuses).toContain("Correlations could not be loaded. The evidence below is unaffected.");
    expect(statuses).toContain("No evidence in the window for these filters yet.");
  });
});

describe("not-found page", () => {
  it("is accessible", async () => {
    await expectAccessible(<NotFound />);
  });
});
