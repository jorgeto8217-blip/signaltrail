import { EVENT_KINDS } from "@signaltrail/contracts";
import Link from "next/link";
import { notFound } from "next/navigation";
import {
  ApiError,
  getCorrelations,
  getIncident,
  getTimeline,
  getWorkspace,
  listRepositories,
  type CorrelationsAnswer,
  type Incident,
  type Repository,
  type TimelinePage,
  type Workspace,
} from "../../../../../lib/api";
import {
  KIND_LABELS,
  STATUS_LABELS,
  describeEvent,
  formatLookback,
  formatOffset,
  formatUtc,
  hrefWith,
  incidentChangedSince,
  isAdverse,
  looksLikeId,
  readEvidenceParams,
  shortSha,
  startDividerIndex,
} from "../../../../../lib/evidence";
import { STRENGTH_LABELS, citedEventIds, ruleLabel, splitByStrength } from "../../../../../lib/correlations";
import { apiProblem } from "../../../../errors";

export const dynamic = "force-dynamic";

const PAGE_SIZE = 50;

interface Props {
  params: Promise<{ workspaceId: string; incidentId: string }>;
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}

export default async function EvidencePage({ params, searchParams }: Props) {
  const { workspaceId, incidentId } = await params;
  if (!looksLikeId("ws", workspaceId) || !looksLikeId("inc", incidentId)) notFound();
  const rawQuery = await searchParams;
  const base = `/workspaces/${workspaceId}/incidents/${incidentId}`;

  let workspace: Workspace;
  let incident: Incident;
  let repositories: Repository[];
  let timeline: TimelinePage | null = null;
  let invalidCursor = false;
  let query: ReturnType<typeof readEvidenceParams>;
  try {
    [workspace, incident, repositories] = await Promise.all([
      getWorkspace(workspaceId),
      getIncident(workspaceId, incidentId),
      listRepositories(workspaceId),
    ]);
    query = readEvidenceParams(rawQuery, incident.repositoryIds);
    try {
      timeline = await getTimeline(workspaceId, incidentId, {
        ...(query.kind === undefined ? {} : { kind: query.kind }),
        ...(query.repositoryId === undefined ? {} : { repositoryId: query.repositoryId }),
        ...(query.cursor === undefined ? {} : { cursor: query.cursor }),
        limit: PAGE_SIZE,
      });
    } catch (error) {
      if (!(error instanceof ApiError && error.code === "invalid_cursor")) throw error;
      invalidCursor = true;
    }
  } catch (error) {
    return apiProblem(error);
  }

  // Correlations are secondary to the evidence: if they can't be read, the
  // timeline still renders with a notice in their place.
  let correlations: CorrelationsAnswer | null = null;
  try {
    correlations = await getCorrelations(workspaceId, incidentId);
  } catch {
    correlations = null;
  }

  // The timeline answer carries the window it was read with; prefer it over the
  // detail read in case the incident changed between the two requests.
  const window = timeline?.incident.evidenceWindow ?? incident.evidenceWindow;
  const version = timeline?.incident.version ?? incident.version;
  const names = new Map(repositories.map((r) => [r.id, r.fullName]));
  const filters = { kind: query.kind, repo: query.repositoryId };
  const events = timeline?.data ?? [];
  const divider =
    timeline === null
      ? null
      : startDividerIndex(events, incident.startedAt, {
          alreadyShown: query.dividerShown,
          last: timeline.nextCursor === null,
        });
  const dividerShownByNow = query.dividerShown || divider !== null;

  return (
    <main id="main" tabIndex={-1}>
      <nav className="breadcrumbs" aria-label="Breadcrumbs">
        <Link href="/">Workspaces</Link> /{" "}
        <Link href={`/workspaces/${workspaceId}/incidents`}>{workspace.name}</Link> /{" "}
        <span aria-current="page">{incident.id}</span>
      </nav>
      <h1>{incident.title}</h1>
      {incident.summary !== null && <p>{incident.summary}</p>}

      <dl className="facts">
        <dt>Severity</dt>
        <dd>{incident.severity}</dd>
        <dt>Status</dt>
        <dd>
          {STATUS_LABELS[incident.status]}
          {incident.mitigatedAt !== null && <> · mitigated {formatUtc(incident.mitigatedAt)}</>}
          {incident.resolvedAt !== null && <> · resolved {formatUtc(incident.resolvedAt)}</>}
        </dd>
        <dt>Started</dt>
        <dd>{formatUtc(incident.startedAt)}</dd>
        <dt>Evidence window</dt>
        <dd>
          {formatUtc(window.from)} → {window.to === null ? "now (open until resolved)" : formatUtc(window.to)}{" "}
          <span className="muted">(lookback {formatLookback(incident.lookbackMinutes)})</span>
        </dd>
        <dt>Repositories</dt>
        <dd>{incident.repositoryIds.map((id) => names.get(id) ?? id).join(", ")}</dd>
        <dt>Version</dt>
        <dd>{version}</dd>
      </dl>

      <Correlations
        answer={correlations}
        names={names}
        startedAt={incident.startedAt}
        workspaceId={workspaceId}
        onThisPage={new Set(events.map((e) => e.id))}
      />

      <h2>Evidence</h2>
      <p className="muted">
        Observed events from the covered repositories inside the evidence window, oldest first. Each evidence ID is
        what findings and reports cite.
      </p>

      <form className="filters" method="get" action={base} aria-label="Filter evidence">
        <label>
          Kind
          <select name="kind" defaultValue={query.kind ?? ""}>
            <option value="">Any</option>
            {EVENT_KINDS.map((k) => (
              <option key={k} value={k}>
                {KIND_LABELS[k]}
              </option>
            ))}
          </select>
        </label>
        <label>
          Repository
          <select name="repo" defaultValue={query.repositoryId ?? ""}>
            <option value="">All covered</option>
            {incident.repositoryIds.map((id) => (
              <option key={id} value={id}>
                {names.get(id) ?? id}
              </option>
            ))}
          </select>
        </label>
        <button type="submit">Filter</button>
      </form>

      {incidentChangedSince(query.seenVersion, version) && (
        <p className="notice" role="status">
          The incident changed while you were paging (version {query.seenVersion} → {version}), so its evidence window
          may have moved. <Link href={hrefWith(base, filters)}>Reload from the beginning</Link>.
        </p>
      )}

      {invalidCursor || timeline === null ? (
        <p className="notice" role="status">
          That page link is no longer valid. <Link href={hrefWith(base, filters)}>Start from the earliest evidence</Link>
          .
        </p>
      ) : events.length === 0 ? (
        <p role="status">
          {query.cursor !== undefined
            ? "No later evidence."
            : `No evidence in the window${query.kind || query.repositoryId ? " for these filters" : ""} yet.`}
        </p>
      ) : (
        <div className="table-scroll">
          <table>
            <caption className="muted">Timeline order, times in UTC</caption>
            <thead>
              <tr>
                <th scope="col">When</th>
                <th scope="col">Kind</th>
                <th scope="col">What happened</th>
                <th scope="col">Repository · commit</th>
                <th scope="col">Evidence ID · provenance</th>
              </tr>
            </thead>
            <tbody>
              {events.flatMap((event, index) => {
                const rows = [];
                if (divider === index) rows.push(<StartDivider key="start" startedAt={incident.startedAt} />);
                const adverse = isAdverse(event);
                rows.push(
                  <tr key={event.id} id={event.id} className={adverse ? "adverse" : undefined}>
                    <td>
                      {formatUtc(event.occurredAt)}
                      <div className="muted">{formatOffset(event.occurredAt, incident.startedAt)}</div>
                    </td>
                    <td>
                      {KIND_LABELS[event.kind]}
                      {adverse && <div className="adverse-tag">Adverse</div>}
                    </td>
                    <td>{describeEvent(event)}</td>
                    <td>
                      {event.repository.owner}/{event.repository.name}
                      {event.commitSha !== null && (
                        <div>
                          <CommitLink workspaceId={workspaceId} sha={event.commitSha} />
                        </div>
                      )}
                    </td>
                    <td>
                      <span className="mono">{event.id}</span>
                      <div className="muted">
                        {event.source} {event.sourceId} · delivery <span className="mono">{event.provenance.deliveryId}</span>
                      </div>
                      {event.provenance.fixture !== undefined && (
                        <div className="muted">Synthetic fixture: {event.provenance.fixture}</div>
                      )}
                    </td>
                  </tr>,
                );
                return rows;
              })}
              {divider === events.length && <StartDivider key="start" startedAt={incident.startedAt} />}
            </tbody>
          </table>
        </div>
      )}

      {(query.cursor !== undefined || timeline?.nextCursor) && (
        <nav className="pager" aria-label="Evidence pages">
          {query.cursor !== undefined && <Link href={hrefWith(base, filters)}>Earliest evidence</Link>}
          {timeline?.nextCursor && (
            <Link
              href={hrefWith(base, {
                ...filters,
                cursor: timeline.nextCursor,
                v: version,
                started: dividerShownByNow ? 1 : undefined,
              })}
            >
              Later evidence
            </Link>
          )}
        </nav>
      )}
    </main>
  );
}

/**
 * Short SHA linking to the incidents whose evidence holds this commit. The
 * full SHA is in the link's text for screen readers and in the search field
 * it opens, so it doesn't depend on a hover-only tooltip.
 */
function CommitLink({ workspaceId, sha }: { workspaceId: string; sha: string }) {
  return (
    <Link className="mono" href={hrefWith(`/workspaces/${workspaceId}/incidents`, { commit: sha })} title={sha}>
      {shortSha(sha)}
      <span className="visually-hidden"> (commit {sha}: find incidents with this commit)</span>
    </Link>
  );
}

function StartDivider({ startedAt }: { startedAt: string }) {
  return (
    <tr className="start-divider">
      <td colSpan={5}>Incident started {formatUtc(startedAt)}</td>
    </tr>
  );
}

function Correlations({
  answer,
  names,
  startedAt,
  workspaceId,
  onThisPage,
}: {
  answer: CorrelationsAnswer | null;
  names: Map<string, string>;
  startedAt: string;
  workspaceId: string;
  /** Evidence IDs shown in this page's timeline; only those can be jumped to. */
  onThisPage: ReadonlySet<string>;
}) {
  if (answer === null) {
    return (
      <section aria-labelledby="correlations">
        <h2 id="correlations">Correlations</h2>
        <p className="notice" role="status">
          Correlations could not be loaded. The evidence below is unaffected.
        </p>
      </section>
    );
  }
  const { exact, timeOnly } = splitByStrength(answer.data);
  const groups = [
    { strength: "exact_commit" as const, items: exact },
    { strength: "time_only" as const, items: timeOnly },
  ];
  return (
    <section aria-labelledby="correlations">
      <h2 id="correlations">Correlations</h2>
      <p className="muted">{answer.caveat}</p>
      {answer.truncated && (
        <p className="notice" role="status">
          The window holds more deployments or alerts than one request reads; some correlations may be missing.
        </p>
      )}
      {groups.map(({ strength, items }) => (
        <div key={strength} className={`correlation-group ${strength}`}>
          <h3>
            {STRENGTH_LABELS[strength].title} <span className="muted">({items.length})</span>
          </h3>
          <p className="muted">{STRENGTH_LABELS[strength].note}</p>
          {items.length === 0 ? (
            <p>None in this window.</p>
          ) : (
            <ul className="correlations">
              {items.map((c) => (
                <li key={`${c.rule}:${c.repositoryId}:${c.deployment.deploymentId}:${c.commitSha}`}>
                  <span className={`strength-tag ${strength}`}>{STRENGTH_LABELS[strength].badge}</span>{" "}
                  <strong>
                    {c.deployment.deploymentId} · {names.get(c.repositoryId) ?? c.repositoryId}
                  </strong>{" "}
                  <span className="muted">
                    ({formatOffset(c.deployment.firstStatusAt, startedAt)}, commit{" "}
                    <CommitLink workspaceId={workspaceId} sha={c.commitSha} />
                    )
                  </span>
                  <p>{c.explanation}</p>
                  <div className="muted">
                    Rule <span className="mono">{ruleLabel(c)}</span>
                    {c.strength === "time_only" && <> · proximity {c.parameters.proximityMinutes} min</>} · cites{" "}
                    {citedEventIds(c).map((id, i) => (
                      <span key={id}>
                        {i > 0 && ", "}
                        {onThisPage.has(id) ? (
                          <a className="mono" href={`#${id}`}>
                            {id}
                          </a>
                        ) : (
                          <span>
                            <span className="mono">{id}</span> (not on this page)
                          </span>
                        )}
                      </span>
                    ))}
                  </div>
                </li>
              ))}
            </ul>
          )}
        </div>
      ))}
    </section>
  );
}
