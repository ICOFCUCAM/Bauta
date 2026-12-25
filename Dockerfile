# syntax=docker/dockerfile:1

# Debian (glibc) rather than Alpine: the Deno runtime for Edge Functions needs glibc.
FROM node:22-bookworm-slim AS build
WORKDIR /app
COPY package.json package-lock.json tsconfig.json ./
# Lifecycle scripts stay off; deno's binary ships in a platform package (@deno/linux-*-glibc).
RUN npm ci --ignore-scripts
COPY src ./src
RUN npm run build && npm prune --omit=dev --ignore-scripts \
  && node -e "require('fs').copyFileSync(require.resolve('@deno/linux-' + (process.arch === 'arm64' ? 'arm64' : 'x64') + '-glibc/deno'), 'node_modules/deno/deno')" \
  && chmod +x node_modules/deno/deno && node_modules/deno/deno --version

FROM node:22-bookworm-slim
LABEL org.opencontainers.image.title="Bauta" \
      org.opencontainers.image.description="Self-defending backend platform on PostgreSQL" \
      org.opencontainers.image.licenses="Apache-2.0"
WORKDIR /app
# PostgreSQL 17 client tools for backups and upgrades (pg_dump must be at least as new as the
# server; 17 covers 14-17), and the PostgreSQL 16 and 17 servers for in-place major upgrades
# (`pg-upgrade --data-dir`, which needs both versions' binaries; no cluster is created or run here).
# From the PostgreSQL project's own repository; Debian's are too old.
# ffmpeg: video thumbnails and media metadata (local files only, time-limited; see src/images/video.ts).
# bubblewrap: the OS sandbox around Edge Function processes (src/functions/sandbox.ts); prlimit and
# setpriv come with util-linux, which the base image already has.
RUN apt-get update \
  && apt-get install -y --no-install-recommends ca-certificates curl \
  && install -d /usr/share/postgresql-common/pgdg /etc/postgresql-common \
  && curl -fsSL -o /usr/share/postgresql-common/pgdg/apt.postgresql.org.asc https://www.postgresql.org/media/keys/ACCC4CF8.asc \
  && echo "deb [signed-by=/usr/share/postgresql-common/pgdg/apt.postgresql.org.asc] https://apt.postgresql.org/pub/repos/apt bookworm-pgdg main" > /etc/apt/sources.list.d/pgdg.list \
  && echo "create_main_cluster = false" > /etc/postgresql-common/createcluster.conf \
  && apt-get update \
  && apt-get install -y --no-install-recommends postgresql-client-17 postgresql-16 postgresql-17 ffmpeg bubblewrap \
  && apt-get purge -y curl && apt-get autoremove -y && rm -rf /var/lib/apt/lists/*
ENV NODE_ENV=production \
    STORAGE_DIR=/data/storage \
    FUNCTIONS_DIR=/data/functions \
    BACKUP_DIR=/data/backups \
    PG_BIN_DIR=/usr/lib/postgresql/17/bin
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
# The lockfile: the compliance evidence pack's SBOM is made from it (docs/compliance.md).
COPY package.json package-lock.json ./
COPY migrations ./migrations
COPY rules ./rules
COPY studio ./studio
COPY site ./site
COPY runtime ./runtime
# The licence and policy files, shown in Studio (Licence → Documents) without reaching GitHub.
COPY LICENSE SECURITY.md CODE_OF_CONDUCT.md CONTRIBUTING.md ./
COPY clients/csharp/LICENSE ./clients/csharp/LICENSE
COPY clients/dart/LICENSE ./clients/dart/LICENSE
COPY clients/kotlin/LICENSE ./clients/kotlin/LICENSE
COPY clients/swift/LICENSE ./clients/swift/LICENSE
# Nothing runs npm or corepack in the image (dependencies are installed in the build stage, and
# Edge Functions use Deno): remove them, and the vulnerabilities their bundled packages bring.
RUN rm -rf /usr/local/lib/node_modules/npm /usr/local/lib/node_modules/corepack \
    /usr/local/bin/npm /usr/local/bin/npx /usr/local/bin/corepack
RUN mkdir -p /data/storage /data/functions /data/backups && chown -R node:node /data
USER node
EXPOSE 8000 6543 5433
STOPSIGNAL SIGTERM
HEALTHCHECK --interval=30s --timeout=3s --start-period=10s \
  CMD node -e "fetch('http://127.0.0.1:8000/health/live').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"
CMD ["node", "--enable-source-maps", "dist/index.js"]
