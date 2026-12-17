import { apiDir, runOnce } from "./servers.js";

export interface WorkerLine {
  msg: string;
  [field: string]: unknown;
}

/**
 * Runs the built worker once (`dist/worker.js --once`): it settles every due
 * webhook delivery, relays due outbox messages (printed, since no
 * `OUTBOX_PUBLISH_URL` is set) and exits. Returns its JSON log lines.
 */
export async function runWorkerOnce(): Promise<WorkerLine[]> {
  const env: NodeJS.ProcessEnv = { ...process.env, NODE_ENV: "production", TRACE_EXPORT: "none" };
  delete env.OUTBOX_PUBLISH_URL;
  const output = await runOnce("worker", [`${apiDir}dist/worker.js`, "--once"], apiDir, env);
  return output
    .split("\n")
    .filter((line) => line.startsWith("{"))
    .map((line) => JSON.parse(line) as WorkerLine);
}
