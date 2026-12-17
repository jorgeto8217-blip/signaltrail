import { createHmac } from "node:crypto";

/** Minimal JSON client for the walkthrough: one call per request, nothing cached. */

export interface ApiResponse<T = Record<string, unknown>> {
  status: number;
  body: T;
  text: string;
}

// The walkthrough reads many response shapes; `any` keeps the assertions short.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type Json = any;

export function apiClient(baseUrl: string) {
  async function call(
    method: string,
    path: string,
    token: string | null,
    body?: unknown,
    extraHeaders: Record<string, string> = {},
  ): Promise<ApiResponse<Json>> {
    const headers: Record<string, string> = { accept: "application/json", ...extraHeaders };
    if (token !== null) headers.authorization = `Bearer ${token}`;
    let payload: string | undefined;
    if (body !== undefined) {
      headers["content-type"] = "application/json";
      payload = typeof body === "string" ? body : JSON.stringify(body);
    }
    const response = await fetch(`${baseUrl}${path}`, { method, headers, ...(payload !== undefined ? { body: payload } : {}) });
    const text = await response.text();
    return { status: response.status, body: text ? JSON.parse(text) : {}, text };
  }

  return {
    get: (path: string, token: string | null) => call("GET", path, token),
    post: (path: string, token: string | null, body: unknown = {}) => call("POST", path, token, body),
    patch: (path: string, token: string | null, body: unknown) => call("PATCH", path, token, body),
    /** Sends exact bytes to the GitHub webhook receiver, signed like GitHub does. */
    webhook: (repositoryId: string, secret: string, event: string, deliveryId: string, raw: string) =>
      call("POST", `/v1/webhooks/github/${repositoryId}`, null, raw, {
        "x-github-event": event,
        "x-github-delivery": deliveryId,
        "x-hub-signature-256": `sha256=${createHmac("sha256", secret).update(raw).digest("hex")}`,
      }),
  };
}

/** Fetches a server-rendered page and returns its HTML with React's text separators removed. */
export async function page(baseUrl: string, path: string): Promise<{ status: number; html: string }> {
  const response = await fetch(`${baseUrl}${path}`);
  const html = (await response.text()).replaceAll("<!-- -->", "");
  return { status: response.status, html };
}
