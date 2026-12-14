import { defineConfig } from "vitest/config";

export default defineConfig({
  // tsconfig keeps JSX for Next.js ("preserve"); the page tests render it with React's runtime.
  esbuild: { jsx: "automatic" },
  test: {
    include: ["lib/**/*.test.ts", "test/**/*.test.{ts,tsx}"],
  },
});
