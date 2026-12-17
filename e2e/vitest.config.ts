import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["test/**/*.e2e.test.ts"],
    environment: "node",
    // Migrates and seeds PostgreSQL, then starts the built API and `next start` once for the run.
    globalSetup: ["src/servers.ts"],
    // One walkthrough, in order: later steps use what earlier ones created.
    fileParallelism: false,
    sequence: { concurrent: false },
    testTimeout: 60_000,
    hookTimeout: 180_000,
  },
});
