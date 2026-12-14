import { notFound } from "next/navigation";
import { ApiError, ApiUnavailableError } from "../lib/api";

/**
 * Turns API failures into a page: 404s (including workspaces the token is not
 * a member of) become the not-found page, an unreachable API or a missing
 * token become a notice. Anything else is rethrown.
 */
export function apiProblem(error: unknown) {
  if (error instanceof ApiError && error.status === 404) notFound();
  if (error instanceof ApiUnavailableError) {
    return (
      <main id="main" tabIndex={-1}>
        <h1>SignalTrail</h1>
        <p role="alert">{error.message}</p>
        <p>
          Start the API and set <code>SIGNALTRAIL_API_URL</code> and <code>SIGNALTRAIL_API_TOKEN</code> for the web
          app (the token is one printed by <code>pnpm db:seed</code>).
        </p>
      </main>
    );
  }
  throw error;
}
