# syntax=docker/dockerfile:1
# Where the build stage runs: the image's own platform, unless scripts/deploy/package.mjs says this machine's
# (nothing taken from it is compiled here, and Node is unreliable under emulation; the runner's one binary is
# the target's: scripts/runner-dist.mjs).
ARG INKLEDGER_BUILD_PLATFORM
# Pinned by digest (reproducible builds; Dependabot proposes updates).
FROM --platform=${INKLEDGER_BUILD_PLATFORM:-$TARGETPLATFORM} node:26-alpine@sha256:6bd9ab43c0ec0190ca7b2d193906cb8b7edf6e7f4afa43ddeccd6452710bffb5 AS build
WORKDIR /app
RUN apk add --no-cache python3 make g++
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml .npmrc ./
# Node 25+ ships without Corepack: the pnpm of "packageManager", installed with npm.
RUN npm install -g --ignore-scripts "$(node -p 'require("./package.json").packageManager')"
RUN pnpm install --frozen-lockfile
COPY . .
# The platform of the image being made (buildx sets it), for the runner's Claude Code binary.
ARG TARGETARCH
# The AI runner's files go aside before the prune (its SDK is a dev dependency): the server's dist/ stays as it was.
RUN pnpm run build && node scripts/runner-dist.mjs /runner && pnpm prune --prod --ignore-scripts \
    # Kept by the prune as drizzle-orm's optional peers, never loaded by the server: PGlite (tests,
    # pglite: URLs only), TypeScript (types), better-sqlite3 (a migration script). ~70 MB less.
    && rm -rf node_modules/.pnpm/@electric-sql+pglite@* node_modules/.pnpm/typescript@* node_modules/.pnpm/better-sqlite3@*

# The AI runner (docker build --target runner; docs/work/ai-layer.md §4): issue planning paid with a key,
# beside the server and without its secrets. Claude Code over the repositories each job checks out
# with git over ssh. Before the server's stage, which stays the default target.
FROM node:26-alpine@sha256:6bd9ab43c0ec0190ca7b2d193906cb8b7edf6e7f4afa43ddeccd6452710bffb5 AS runner
# The commit built: an update from a package checks it (scripts/docker-cluster.mjs).
ARG INKLEDGER_COMMIT=""
LABEL org.opencontainers.image.source="https://github.com/inkledger/inkledger" \
      org.opencontainers.image.description="inkledger AI runner — issue planning paid with a key" \
      org.opencontainers.image.licenses="MIT" \
      io.inkledger.commit="${INKLEDGER_COMMIT}"
WORKDIR /app
ENV NODE_ENV=production \
    AI_REPOS_DIR=/app/ai-repos \
    AI_RUNNER_PORT=47830
# git and ssh: the repositories; bash and ripgrep: Claude Code's own tools; libgcc/libstdc++: its binary.
RUN apk add --no-cache git openssh-client bash ripgrep libgcc libstdc++ && mkdir -p /app/ai-repos && chown node:node /app/ai-repos
COPY --from=build --chown=node:node /runner/ ./
USER node
EXPOSE 47830
VOLUME ["/app/ai-repos"]
# /health answers only with the runner's token.
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --start-interval=2s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+process.env.AI_RUNNER_PORT+'/health',{headers:{authorization:'Bearer '+process.env.AI_RUNNER_TOKEN}}).then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"
CMD ["node", "dist/ai-runner.js"]

FROM node:26-alpine@sha256:6bd9ab43c0ec0190ca7b2d193906cb8b7edf6e7f4afa43ddeccd6452710bffb5 AS app
# The commit built (docker build --build-arg INKLEDGER_COMMIT=…: CI and scripts/docker-update.mjs),
# and that this server knows INKLEDGER_ROLE: the cluster's script refuses an image without them.
ARG INKLEDGER_COMMIT=""
LABEL org.opencontainers.image.source="https://github.com/inkledger/inkledger" \
      org.opencontainers.image.description="inkledger — your time, from every tracker" \
      org.opencontainers.image.licenses="MIT" \
      io.inkledger.roles="1" \
      io.inkledger.commit="${INKLEDGER_COMMIT}"
WORKDIR /app
# 1 only for an image CI builds from a release tag: the apps may then be sent to that release (api/lib/version.ts).
ARG INKLEDGER_RELEASED=0
ENV NODE_ENV=production \
    PORT=47823 \
    MIGRATIONS_DIR=/app/drizzle \
    INKLEDGER_RELEASED=${INKLEDGER_RELEASED}
# pg_dump / pg_restore: scheduled backups (Settings → Backup); restic and GNU tar: off-site copies
# (a restic repository, the /app/data archive beside each dump).
RUN apk add --no-cache tzdata postgresql17-client restic tar && mkdir -p /app/data /backups && chown node:node /app/data /backups
COPY --from=build --chown=node:node /app/package.json ./
COPY --from=build --chown=node:node /app/node_modules ./node_modules
COPY --from=build --chown=node:node /app/dist ./dist
# The commit, told to the process too: the Cluster page compares the canary's with production's.
ENV INKLEDGER_COMMIT=${INKLEDGER_COMMIT}
COPY --from=build --chown=node:node /app/drizzle ./drizzle
USER node
EXPOSE 47823 3443
VOLUME ["/app/data"]
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD wget -qO- http://127.0.0.1:${PORT}/api/health || exit 1
CMD ["node", "dist/boot.js"]

# The demo image (ghcr.io/inkledger/inkledger-demo, GitHub Codespaces: .devcontainer/): the app,
# never writing to a tracker, nothing fetched from outside, and the fictional company seeded into a
# brand-new database (api/demo/seed.ts refuses one in use). It trusts its proxy's X-Forwarded-Host
# (Codespaces' forwarded port); the app's own image never does.
FROM app AS demo
LABEL org.opencontainers.image.description="inkledger demo — fictional data, never writes to a tracker"
ENV PROVIDERS_READ_ONLY=1 \
    STORE_URL=off \
    WEATHER=off \
    SYNC_INTERVAL_MIN=0 \
    TRUST_FORWARDED_HOST=1 \
    ALLOWED_HOSTS=* \
    DEMO_PASSWORD=inkledger-demo
COPY --chown=node:node scripts/demo-entry.sh ./demo-entry.sh
CMD ["sh", "demo-entry.sh"]

# nginx behind a proxy that already ends TLS (docker build --target proxy; deploy/behind-proxy.yml):
# its configuration is in the image, so a deploy carries it and the server needs no checkout.
FROM nginx:alpine@sha256:713fc2ebfd92e8217db451477182ee91944b123d2b1ee9fd5a8c6e91ca6c3a11 AS proxy
COPY deploy/nginx/behind-proxy.conf /etc/nginx/inkledger/inkledger.conf
COPY deploy/nginx/behind-proxy-canary.conf /etc/nginx/inkledger/canary.conf
COPY deploy/nginx/upstream.conf /etc/nginx/inkledger/upstream.conf
COPY deploy/nginx/behind-proxy.sh /usr/local/bin/behind-proxy
RUN mkdir -p /etc/nginx/state
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --start-interval=1s --retries=3 \
  CMD wget -qO- http://127.0.0.1:8081/ || exit 1
ENTRYPOINT ["sh", "/usr/local/bin/behind-proxy"]
CMD []

# The app's image stays the default target (docker build . / docker compose build).
FROM app
