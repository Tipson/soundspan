# =============================================================================
# soundspan Backend Dockerfile
# =============================================================================
# Targets:
# - api-runtime (default): compiled backend API runtime (JS + migrations entrypoint)
# - worker-runtime: slim worker runtime (compiled JS + production dependencies)
# =============================================================================

# Stage 1: Full dependencies for build
FROM node:24.22.3-bookworm-slim@sha256:dc26ae92c9fb15cf6b1d63e20f0944b2efe0f115b20e00be48fb23fceb061c54 AS deps

WORKDIR /app

# Keep dependency fetches resilient on hosts whose IPv6 route is advertised but
# unusable. BuildKit caches npm/Prisma downloads outside the image, so source-only
# rebuilds do not redownload the dependency graph.
ENV NODE_OPTIONS=--dns-result-order=ipv4first \
    NPM_CONFIG_FETCH_RETRIES=10 \
    NPM_CONFIG_FETCH_RETRY_MINTIMEOUT=10000 \
    NPM_CONFIG_FETCH_RETRY_MAXTIMEOUT=120000 \
    NPM_CONFIG_FETCH_TIMEOUT=300000 \
    NPM_CONFIG_MAXSOCKETS=4

# Prisma selects its migration engine from the OpenSSL ABI detected while npm
# installs @prisma/engines. node:bookworm-slim does not guarantee libssl is
# present in this build stage; without it Prisma falls back to the Debian 11
# engine and later attempts a network download when the Debian 12 runtime
# starts. Install OpenSSL before npm ci so the image contains the Bookworm
# (debian-openssl-3.0.x) schema engine and migrations remain fully offline.
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates curl openssl && \
    rm -rf /var/lib/apt/lists/*

# Inject monorepo contract package into /packages so file:../packages/* links resolve.
COPY --from=media-metadata-contract . /packages/media-metadata-contract

# Copy dependency manifests first for better layer caching
COPY package*.json ./
COPY prisma ./prisma/
# Prisma 7 CLI reads schema/migrations/datasource config from prisma.config.ts
COPY prisma.config.ts ./
COPY databaseUrl.js ./
COPY scripts/prisma-cache.mjs ./scripts/prisma-cache.mjs

# Prepare the lockfile-pinned migration engine before Prisma postinstall. The
# cache and its helper stay in build stages; normal npm lifecycle scripts run.
RUN --mount=type=cache,id=soundspan-npm-backend,target=/root/.npm,sharing=locked \
    --mount=type=cache,id=soundspan-prisma,target=/root/.cache/prisma,sharing=locked \
    XDG_CACHE_HOME=/root/.cache node scripts/prisma-cache.mjs && \
    npm ci --prefer-offline

# Build local contract package expected by backend imports.
RUN npx tsc -p /packages/media-metadata-contract/tsconfig.json

# Generate Prisma client once against repo schema
RUN --mount=type=cache,id=soundspan-prisma,target=/root/.cache/prisma,sharing=locked \
    XDG_CACHE_HOME=/root/.cache node scripts/prisma-cache.mjs && \
    npx prisma generate

# Stage 2: Build TypeScript output for runtime stages
FROM deps AS build

# Copy source and build
COPY src ./src
COPY tsconfig.json ./
RUN npm run build && \
    mkdir -p dist/config && \
    cp src/config/vibe-vocabulary.json dist/config/vibe-vocabulary.json

# Stage 3: Prune to production dependencies for slim worker image
FROM build AS worker-deps
RUN --mount=type=cache,id=soundspan-prisma,target=/root/.cache/prisma,sharing=locked \
    XDG_CACHE_HOME=/root/.cache node scripts/prisma-cache.mjs && \
    npm prune --omit=dev && npm cache clean --force

# Stage 4: Slim worker runtime (compiled JS + prod deps)
FROM node:24.22.3-bookworm-slim@sha256:dc26ae92c9fb15cf6b1d63e20f0944b2efe0f115b20e00be48fb23fceb061c54 AS worker-runtime

WORKDIR /app

# ffmpeg is required by durable track identity (#457): scanner and audio-hash
# backfill stream hashing run in the worker process.
RUN apt-get update && apt-get upgrade -y && apt-get install -y --no-install-recommends \
    tini \
    openssl \
    ffmpeg \
    && rm -rf /var/lib/apt/lists/*

# Copy minimal runtime artifacts
COPY --from=worker-deps --chown=node:node /app/node_modules ./node_modules
COPY --from=worker-deps --chown=node:node /app/package*.json ./
COPY --from=worker-deps --chown=node:node /app/prisma ./prisma
COPY --from=worker-deps --chown=node:node /app/dist ./dist
COPY --from=worker-deps --chown=node:node /app/databaseUrl.js ./databaseUrl.js
COPY --from=worker-deps --chown=node:node /packages/media-metadata-contract /packages/media-metadata-contract

# Create writable runtime dirs and harden image
RUN mkdir -p /app/cache /app/logs && \
    chown -R node:node /app/cache /app/logs && \
    rm -f /usr/bin/wget /usr/bin/curl /bin/wget /bin/curl 2>/dev/null || true && \
    rm -f /usr/bin/nc /bin/nc /usr/bin/ncat /usr/bin/netcat 2>/dev/null || true && \
    rm -f /usr/bin/ftp /usr/bin/tftp /usr/bin/telnet 2>/dev/null || true && \
    rm -rf /usr/local/lib/node_modules /usr/local/bin/npm /usr/local/bin/npx /usr/local/bin/corepack

USER node

ENTRYPOINT ["/usr/bin/tini", "--"]
CMD ["node", "dist/worker.js"]

# Stage: prune to prod deps but keep a working Prisma CLI for the entrypoint's
# `./node_modules/.bin/prisma migrate deploy`. Prisma 7's prisma.config.ts imports
# "prisma/config", which must resolve from the app's own node_modules, so the
# CLI is reinstalled locally after prune (a global CLI cannot satisfy it).
FROM build AS api-deps
RUN --mount=type=cache,id=soundspan-npm-backend,target=/root/.npm,sharing=locked \
    --mount=type=cache,id=soundspan-prisma,target=/root/.cache/prisma,sharing=locked \
    XDG_CACHE_HOME=/root/.cache node scripts/prisma-cache.mjs && \
    PRISMA_VERSION=$(node -p "require('./node_modules/prisma/package.json').version") && \
    npm prune --omit=dev && \
    npm install --no-save --prefer-offline prisma@"$PRISMA_VERSION"

# Stage 5: API runtime (compiled JS + migrations entrypoint; default backend target)
FROM node:24.22.3-bookworm-slim@sha256:dc26ae92c9fb15cf6b1d63e20f0944b2efe0f115b20e00be48fb23fceb061c54 AS api-runtime

WORKDIR /app

# ffmpeg is required by API runtime (transcoding/audio paths).
RUN apt-get update && apt-get upgrade -y && apt-get install -y --no-install-recommends \
    tini \
    openssl \
    ffmpeg \
    && rm -rf /var/lib/apt/lists/*

COPY --from=api-deps --chown=node:node /app/node_modules ./node_modules
COPY --from=api-deps --chown=node:node /app/package*.json ./
COPY --from=build --chown=node:node /app/prisma ./prisma
COPY --from=build --chown=node:node /app/prisma.config.ts ./
COPY --from=build --chown=node:node /app/dist ./dist
COPY --from=build --chown=node:node /app/databaseUrl.js ./databaseUrl.js
COPY --from=build --chown=node:node /packages/media-metadata-contract /packages/media-metadata-contract

# Healthcheck + entrypoint
COPY --chown=node:node healthcheck.js ./
COPY docker-entrypoint.sh /usr/local/bin/

# An empty alternate-audio volume inherits this directory's ownership.
RUN install -d -m 0700 -o node -g node /music/.track-audio && \
    mkdir -p /app/cache/covers /app/cache/transcodes /app/logs && \
    chown -R node:node /app/cache /app/logs && \
    sed -i 's/\r$//' /usr/local/bin/docker-entrypoint.sh && \
    chmod +x /usr/local/bin/docker-entrypoint.sh && \
    rm -f /usr/bin/wget /usr/bin/curl /bin/wget /bin/curl 2>/dev/null || true && \
    rm -f /usr/bin/nc /bin/nc /usr/bin/ncat /usr/bin/netcat 2>/dev/null || true && \
    rm -f /usr/bin/ftp /usr/bin/tftp /usr/bin/telnet 2>/dev/null || true && \
    rm -rf /usr/local/lib/node_modules /usr/local/bin/npm /usr/local/bin/npx /usr/local/bin/corepack

USER node

EXPOSE 3006

HEALTHCHECK --interval=30s --timeout=10s --start-period=40s --retries=3 \
    CMD ["node", "healthcheck.js"]

ENTRYPOINT ["/usr/bin/tini", "--", "docker-entrypoint.sh"]
CMD ["node", "dist/index.js"]
