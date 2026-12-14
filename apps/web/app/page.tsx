import Link from "next/link";
import { listWorkspaces, type Workspace } from "../lib/api";
import { apiProblem } from "./errors";

export const dynamic = "force-dynamic";

export default async function HomePage() {
  let workspaces: Workspace[];
  try {
    workspaces = await listWorkspaces();
  } catch (error) {
    return apiProblem(error);
  }

  return (
    <main id="main" tabIndex={-1}>
      <h1>SignalTrail</h1>
      <p>Incident timelines that link every finding to its evidence.</p>
      <h2>Workspaces</h2>
      {workspaces.length === 0 ? (
        <p>This token is not a member of any workspace.</p>
      ) : (
        <ul>
          {workspaces.map((w) => (
            <li key={w.id}>
              <Link href={`/workspaces/${w.id}/incidents`}>{w.name}</Link> <span className="muted">({w.role})</span>
            </li>
          ))}
        </ul>
      )}
    </main>
  );
}
