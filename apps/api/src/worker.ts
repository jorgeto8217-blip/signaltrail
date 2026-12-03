import { PrismaClient } from "@prisma/client";
import { drainDeliveries, runWorker } from "./normalization/processor.js";
import { PrismaStore } from "./store/prisma.js";

/**
 * Normalization worker: turns stored webhook deliveries into timeline events.
 * `--once` settles every due delivery and exits (for scripts and CI);
 * otherwise it polls every WORKER_IDLE_MS (default 1000) until SIGINT/SIGTERM.
 */
const db = new PrismaClient();
const store = new PrismaStore(db);
const log = (message: string, fields: object = {}) =>
  console.log(JSON.stringify({ time: new Date().toISOString(), msg: message, ...fields }));

async function main(): Promise<void> {
  if (process.argv.includes("--once")) {
    log("drained webhook deliveries", await drainDeliveries(store));
    return;
  }
  const controller = new AbortController();
  for (const signal of ["SIGINT", "SIGTERM"] as const) process.once(signal, () => controller.abort());
  const idleMs = Number(process.env.WORKER_IDLE_MS ?? 1000);
  log("worker started", { idleMs });
  await runWorker(store, {
    signal: controller.signal,
    idleMs: Number.isFinite(idleMs) && idleMs > 0 ? idleMs : 1000,
    onDrain: (summary) => log("settled webhook deliveries", summary),
  });
  log("worker stopped");
}

main()
  .catch((error: unknown) => {
    console.error(error);
    process.exitCode = 1;
  })
  .finally(() => db.$disconnect());
