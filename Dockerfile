# syntax=docker/dockerfile:1.7
#
# One build for every process; pick the image with --target:
#   docker build --target api -t signaltrail-api .   # API; also the worker, migrations and demo seed
#   docker build --target web -t signaltrail-web .   # Next.js UI
# compose.yaml does this under the `app` profile (`pnpm app:up`).
# docs/operations/deployment.md covers configuration, start order and upgrades;
# docs/operations/recovery.md what to do when something goes wrong.

ARG NODE_IMAGE=node:20-bookworm-slim

FROM ${NODE_IMAGE} AS base
# Prisma's query engine links against OpenSSL, which the slim image leaves out.
RUN apt-get update \
 && apt-get install -y --no-install-recommends openssl ca-certificates \
 && rm -rf /var/lib/apt/lists/*
ENV npm_config_store_dir=/pnpm/store \
    NEXT_TELEMETRY_DISABLED=1
# pnpm from npm rather than corepack: older corepack releases fail on npm's
# rotated registry signing keys. Keep the version in step with "packageManager".
RUN npm install -g pnpm@9.12.0 && npm cache clean --force
WORKDIR /repo

# ---------------------------------------------------------------------------
# Build: install the workspace from the lockfile, compile contracts, API and
# web app, then copy the API with only its production dependencies to /out/api.
FROM base AS build
COPY . .
RUN --mount=type=cache,id=signaltrail-pnpm,target=/pnpm/store \
    pnpm install --frozen-lockfile
RUN pnpm --filter @signaltrail/contracts build \
 && pnpm --filter @signaltrail/api build \
 && SIGNALTRAIL_WEB_STANDALONE=1 pnpm --filter @signaltrail/web build
RUN --mount=type=cache,id=signaltrail-pnpm,target=/pnpm/store \
    pnpm --filter @signaltrail/api deploy --prod /out/api \
 && cd /out/api \
 && node_modules/.bin/prisma generate

# ---------------------------------------------------------------------------
# API image. Needs DATABASE_URL. The same image runs
#   node dist/main.js                                 API (default)
#   node dist/worker.js                               normalization worker + outbox relay
#   node_modules/.bin/prisma migrate deploy           migrations
#   NODE_ENV=development node dist/seed.js            synthetic demo data (refused in production)
FROM base AS api
ENV NODE_ENV=production \
    API_HOST=0.0.0.0 \
    API_PORT=4000
WORKDIR /app
COPY --from=build --chown=root:root /out/api /app
USER node
EXPOSE 4000
HEALTHCHECK --interval=10s --timeout=3s --start-period=10s --retries=3 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:'+(process.env.API_PORT||4000)+'/health').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"]
CMD ["node", "dist/main.js"]

# ---------------------------------------------------------------------------
# Web image: Next.js standalone server. Pages render on the server, so
# SIGNALTRAIL_API_URL and SIGNALTRAIL_API_TOKEN are read at request time and
# never reach the browser.
FROM ${NODE_IMAGE} AS web
ENV NODE_ENV=production \
    NEXT_TELEMETRY_DISABLED=1 \
    PORT=3000 \
    HOSTNAME=0.0.0.0
WORKDIR /app
COPY --from=build --chown=root:root /repo/apps/web/.next/standalone /app
COPY --from=build --chown=root:root /repo/apps/web/.next/static /app/apps/web/.next/static
USER node
EXPOSE 3000
HEALTHCHECK --interval=10s --timeout=3s --start-period=15s --retries=3 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:'+(process.env.PORT||3000)+'/health').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"]
CMD ["node", "apps/web/server.js"]
