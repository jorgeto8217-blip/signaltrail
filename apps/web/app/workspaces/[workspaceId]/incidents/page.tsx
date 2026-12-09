import Link from "next/link";
import { notFound } from "next/navigation";
import { ApiError, getWorkspace, listIncidents, type IncidentPage, type Workspace } from "../../../../lib/api";
import {
  INCIDENT_SEVERITIES,
  INCIDENT_STATUSES,
  STATUS_LABELS,
  formatUtc,
  hrefWith,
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

  let workspace: Workspace;
  let page: IncidentPage | null = null;
  let invalidCursor = false;
  try {
    workspace = await getWorkspace(workspaceId);
    try {
      page = await listIncidents(workspaceId, { ...query, limit: PAGE_SIZE });
    } catch (error) {
      if (!(error instanceof ApiError && error.code === "invalid_cursor")) throw error;
      invalidCursor = true;
    }
  } catch (error) {
    return apiProblem(error);
  }

  return (
    <main>
      <nav className="breadcrumbs" aria-label="Breadcrumbs">
        <Link href="/">Workspaces</Link> / {workspace.name}
      </nav>
      <h1>Incidents</h1>

      <form className="filters" method="get" action={base}>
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
        <button type="submit">Filter</button>
      </form>

      {invalidCursor || page === null ? (
        <p className="notice" role="status">
          That page link is no longer valid. <Link href={hrefWith(base, { status: query.status, severity: query.severity })}>Start from the newest incident</Link>.
        </p>
      ) : page.data.length === 0 ? (
        <p>No incidents match.</p>
      ) : (
        <div className="table-scroll">
          <table>
            <caption className="muted">Newest start first, times in UTC</caption>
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

      <div className="pager">
        {query.cursor !== undefined && (
          <Link href={hrefWith(base, { status: query.status, severity: query.severity })}>Newest incidents</Link>
        )}
        {page?.nextCursor && (
          <Link href={hrefWith(base, { status: query.status, severity: query.severity, cursor: page.nextCursor })}>
            Older incidents
          </Link>
        )}
      </div>
    </main>
  );
}
