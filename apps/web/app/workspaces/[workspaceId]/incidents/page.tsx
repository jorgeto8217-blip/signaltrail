import Link from "next/link";
import { notFound } from "next/navigation";
import { ApiError, getWorkspace, listIncidents, type IncidentPage, type Workspace } from "../../../../lib/api";
import {
  INCIDENT_SEVERITIES,
  INCIDENT_STATUSES,
  STATUS_LABELS,
  formatUtc,
  MAX_SEARCH_LENGTH,
  hrefWith,
  incidentFilterQuery,
  looksLikeId,
  readIncidentListParams,
} from "../../../../lib/evidence";
import { apiProblem } from "../../../errors";

export const dynamic = "force-dynamic";

const PAGE_SIZE = 25;

interface Props {
  params: Promise<{ workspaceId: string }>;
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}

export default async function IncidentsPage({ params, searchParams }: Props) {
  const { workspaceId } = await params;
  if (!looksLikeId("ws", workspaceId)) notFound();
  const query = readIncidentListParams(await searchParams);
  const base = `/workspaces/${workspaceId}/incidents`;
  const filters = incidentFilterQuery(query);
  const searching = query.q !== undefined || query.commit !== undefined;

  let workspace: Workspace;
  let page: IncidentPage | null = null;
  let invalidCursor = false;
  try {
    workspace = await getWorkspace(workspaceId);
    try {
      page = await listIncidents(workspaceId, {
        ...(query.status === undefined ? {} : { status: query.status }),
        ...(query.severity === undefined ? {} : { severity: query.severity }),
        ...(query.q === undefined ? {} : { q: query.q }),
        ...(query.commit === undefined ? {} : { commitSha: query.commit }),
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

  return (
    <main id="main" tabIndex={-1}>
      <nav className="breadcrumbs" aria-label="Breadcrumbs">
        <Link href="/">Workspaces</Link> / <span aria-current="page">{workspace.name}</span>
      </nav>
      <h1>Incidents</h1>

      <form className="filters" method="get" action={base} role="search" aria-label="Search incidents">
        <label>
          Search
          <input
            type="search"
            name="q"
            defaultValue={query.q ?? ""}
            maxLength={MAX_SEARCH_LENGTH}
            aria-describedby="search-help"
          />
        </label>
        <label>
          Commit SHA
          <input
            type="text"
            name="commit"
            defaultValue={query.commit ?? ""}
            maxLength={40}
            pattern="[0-9a-fA-F]{40}"
            spellCheck={false}
            autoComplete="off"
            className="mono"
            aria-describedby="search-help"
          />
        </label>
        <label>
          Status
          <select name="status" defaultValue={query.status ?? ""}>
            <option value="">Any</option>
            {INCIDENT_STATUSES.map((s) => (
              <option key={s} value={s}>
                {STATUS_LABELS[s]}
              </option>
            ))}
          </select>
        </label>
        <label>
          Severity
          <select name="severity" defaultValue={query.severity ?? ""}>
            <option value="">Any</option>
            {INCIDENT_SEVERITIES.map((s) => (
              <option key={s} value={s}>
                {s}
              </option>
            ))}
          </select>
        </label>
        <button type="submit">Search</button>
        {(searching || query.status !== undefined || query.severity !== undefined) && <Link href={base}>Clear</Link>}
      </form>
      <p id="search-help" className="muted">
        Search matches words in the title or summary, or an exact incident ID. Commit SHA (all 40 characters) finds
        incidents whose evidence window holds an event on that commit.
      </p>

      {invalidCursor || page === null ? (
        <p className="notice" role="status">
          That page link is no longer valid. <Link href={hrefWith(base, filters)}>Start from the newest incident</Link>.
        </p>
      ) : page.data.length === 0 ? (
        <p role="status">{searching ? "No incidents match this search." : "No incidents match."}</p>
      ) : (
        <div className="table-scroll">
          <table>
            <caption className="muted">
              {searching ? "Search results, newest start first" : "Newest start first"}, times in UTC
            </caption>
            <thead>
              <tr>
                <th scope="col">Incident</th>
                <th scope="col">Severity</th>
                <th scope="col">Status</th>
                <th scope="col">Started</th>
                <th scope="col">Repositories</th>
              </tr>
            </thead>
            <tbody>
              {page.data.map((i) => (
                <tr key={i.id}>
                  <td>
                    <Link href={`${base}/${i.id}`}>{i.title}</Link>
                    <div className="muted mono">{i.id}</div>
                  </td>
                  <td>{i.severity}</td>
                  <td>{STATUS_LABELS[i.status]}</td>
                  <td>{formatUtc(i.startedAt)}</td>
                  <td>{i.repositoryIds.length}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      {(query.cursor !== undefined || page?.nextCursor) && (
        <nav className="pager" aria-label="Incident pages">
          {query.cursor !== undefined && <Link href={hrefWith(base, filters)}>Newest incidents</Link>}
          {page?.nextCursor && (
            <Link href={hrefWith(base, { ...filters, cursor: page.nextCursor })}>Older incidents</Link>
          )}
        </nav>
      )}
    </main>
  );
}
