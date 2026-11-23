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
LABEL org.opencontainers.image.title="Stopalava" \
      org.opencontainers.image.description="Self-defending backend platform on PostgreSQL" \
      org.opencontainers.image.licenses="Apache-2.0"
WORKDIR /app
ENV NODE_ENV=production \
    STORAGE_DIR=/data/storage \
    FUNCTIONS_DIR=/data/functions
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
COPY package.json ./
COPY migrations ./migrations
COPY rules ./rules
COPY studio ./studio
COPY runtime ./runtime
RUN mkdir -p /data/storage /data/functions && chown -R node:node /data
USER node
EXPOSE 8000
STOPSIGNAL SIGTERM
HEALTHCHECK --interval=30s --timeout=3s --start-period=10s \
  CMD node -e "fetch('http://127.0.0.1:8000/health/live').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"
CMD ["node", "--enable-source-maps", "dist/index.js"]
