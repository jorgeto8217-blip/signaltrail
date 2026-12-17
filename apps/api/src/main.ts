import { PrismaClient } from "@prisma/client";
import { createTelemetry, metricsTokenFromEnv } from "./obs/telemetry.js";
import { spanSinkFromEnv, Tracer } from "./obs/trace.js";
import { buildServer } from "./server.js";
import { PrismaStore } from "./store/prisma.js";

const port = Number(process.env.API_PORT ?? 4000);
const host = process.env.API_HOST ?? "127.0.0.1";

const db = new PrismaClient();
// TRACE_EXPORT=log writes spans as JSON lines; METRICS_TOKEN turns on GET /metrics.
const telemetry = createTelemetry({
  tracer: new Tracer({ sink: spanSinkFromEnv(process.env.TRACE_EXPORT) }),
  metricsToken: metricsTokenFromEnv(process.env.METRICS_TOKEN),
});
const app = buildServer({ store: new PrismaStore(db), telemetry });

for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.once(signal, () => {
    void app.close().then(() => db.$disconnect()).then(() => process.exit(0));
  });
}

app.listen({ port, host }).catch(async (err) => {
  app.log.error(err);
  await db.$disconnect();
  process.exit(1);
});
