import path from "node:path";

// The container image builds a self-contained server (`.next/standalone`) with
// SIGNALTRAIL_WEB_STANDALONE=1; `next dev` and `next start` keep the default
// output. `next build` runs in apps/web, so the monorepo root is two levels up.
const standalone = process.env.SIGNALTRAIL_WEB_STANDALONE === "1";

/** @type {import('next').NextConfig} */
const nextConfig = {
  reactStrictMode: true,
  poweredByHeader: false,
  ...(standalone && {
    output: "standalone",
    outputFileTracingRoot: path.resolve(process.cwd(), "../.."),
  }),
};

export default nextConfig;
