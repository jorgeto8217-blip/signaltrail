/**
 * Liveness for the container health check and load balancers. It does not
 * call the API: the web server is healthy even while the API is down, and the
 * pages say so themselves.
 */
export const dynamic = "force-dynamic";

export function GET(): Response {
  return Response.json({ status: "ok", service: "signaltrail-web" }, { headers: { "cache-control": "no-store" } });
}
