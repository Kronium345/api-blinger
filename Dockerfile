# syntax=docker/dockerfile:1

# ---- deps: full install for building --------------------------------------------------------
FROM node:24-bookworm-slim AS deps
WORKDIR /app
COPY package.json package-lock.json .npmrc ./
RUN npm ci --ignore-scripts=false

# ---- build: compile TypeScript ----------------------------------------------------------------
FROM deps AS build
COPY tsconfig.json tsconfig.build.json ./
COPY src ./src
COPY scripts ./scripts
COPY data/LICENSE-dbip.md ./data/
# Plan 18: the DB-IP country file for the Spark Coach region check, fetched fresh on every image build
# (falls back to last month's). The build fails if it can't be fetched, so a broken image never ships.
RUN npm run build && npm run geo:update && npm prune --omit=dev

# ---- runtime: production deps + compiled JS, non-root ------------------------------------------
FROM node:24-bookworm-slim AS runtime
ENV NODE_ENV=production \
    PORT=5000
WORKDIR /app
COPY --from=build --chown=node:node /app/package.json ./
COPY --from=build --chown=node:node /app/node_modules ./node_modules
COPY --from=build --chown=node:node /app/dist ./dist
COPY --from=build --chown=node:node /app/data ./data
# YuNet face-detection model for the main-photo check (plan 12).
COPY --chown=node:node models ./models
USER node
EXPOSE 5000
HEALTHCHECK --interval=30s --timeout=3s --start-period=20s --retries=3 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:'+(process.env.PORT||5000)+'/health/live').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"]
# Node is PID 1 and handles SIGTERM itself (graceful shutdown in src/server.ts).
CMD ["node", "dist/server.js"]
