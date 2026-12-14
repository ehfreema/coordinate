# t3-board server image (@t3-board/server)
#
# Multi-stage build on node:22-slim. The builder installs python3/make/g++ so
# better-sqlite3 can compile its native binding if no prebuild matches; the
# runtime stage copies the pruned node_modules from the builder, so the native
# binary is built for exactly this Node/glibc and no compiler toolchain ships
# in the final image.
#
# Run it behind the Tailscale sidecar (see docker-compose.tailscale.yml):
#
#   cp .env.example .env        # fill DISCORD_TOKEN, TAILSCALE_AUTHKEY, ...
#   docker compose -f docker-compose.tailscale.yml up -d --build
#
# The server binds 127.0.0.1 inside the sidecar network namespace; Tailscale
# serves it. Secrets come from .env via compose `env_file` — never bake them
# into the image.

FROM node:22-slim AS builder
WORKDIR /app

# Native build toolchain for better-sqlite3 (needed only in this stage).
RUN apt-get update \
  && apt-get install -y --no-install-recommends python3 make g++ \
  && rm -rf /var/lib/apt/lists/*

# Install dependencies first (better layer caching): manifests only.
COPY package.json package-lock.json tsconfig.base.json ./
COPY packages/shared/package.json ./packages/shared/package.json
COPY packages/server/package.json ./packages/server/package.json
COPY packages/client/package.json ./packages/client/package.json
RUN npm ci

# Build the shared package, then the server.
COPY packages/shared ./packages/shared
COPY packages/server ./packages/server
RUN npm run build -w @t3-board/shared && npm run build -w @t3-board/server

# Drop devDependencies (typescript, @types/*) but keep the better-sqlite3
# native binary built above, matched to node:22-slim.
RUN npm prune --omit=dev

FROM node:22-slim AS runtime
WORKDIR /app

COPY package.json package-lock.json ./
COPY --from=builder /app/node_modules ./node_modules
COPY --from=builder /app/packages/shared/package.json ./packages/shared/package.json
COPY --from=builder /app/packages/shared/dist ./packages/shared/dist
COPY --from=builder /app/packages/server/package.json ./packages/server/package.json
COPY --from=builder /app/packages/server/dist ./packages/server/dist

# Persistent state (SQLite) lives here; compose/native runs should mount a
# volume on /data or back this directory up.
RUN mkdir -p /data && chown node:node /data

ENV NODE_ENV=production DB_PATH=/data/board.db

USER node
EXPOSE 4320
CMD ["node", "packages/server/dist/index.js"]
