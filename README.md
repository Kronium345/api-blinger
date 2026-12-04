# api-blinger

Backend for **Blinger**: _Different roots. Real connections._ An independent API for the
React Native/Expo app in the separate `blinger` repository.

A modular monolith built with Node.js 24 LTS, Express 5, strict TypeScript 6, MongoDB (Mongoose 9),
Zod 4 and Pino. The development specification is the backend `AGENTS.md`. Architecture decisions and open
contract questions with the mobile app are in [docs/decisions.md](docs/decisions.md).

> **Status: Phase 1 (Foundation).** Implemented: config validation, MongoDB connection, error handling,
> request IDs, structured logging, security middleware, rate limiting, `/api/v1`, health probes, OpenAPI,
> tests, Docker, CI and the Render deploy pipeline, plus provider interfaces with mocks. No product features,
> real users or live integrations yet.

## Prerequisites

- Node.js **24 LTS** (`nvm use` reads `.nvmrc`) and npm 10+
- MongoDB as a **replica set** (transactions are required). Either:
  - Docker Desktop: `npm run docker:mongo`, or
  - no Docker: `npm run db:local`, which runs a persistent single-node replica set from the `mongod`
    binary that `mongodb-memory-server` downloads (data in `.data/mongo`)

## Getting started

```bash
npm ci
cp .env.example .env          # local placeholders only; never commit .env
npm run db:local              # or: npm run docker:mongo   (in another terminal)
npm run dev                   # http://localhost:5000
```

Then:

| URL                        | What                                         |
| -------------------------- | -------------------------------------------- |
| `GET /health/live`         | Liveness (no dependencies)                   |
| `GET /health/ready`        | Readiness (MongoDB ping), 503 when not ready |
| `GET /api/v1`              | API version info                             |
| `GET /api/v1/openapi.json` | OpenAPI 3.1 contract                         |
| `GET /api/v1/docs`         | Swagger UI (disabled in production)          |

For a physical device, point the app's `EXPO_PUBLIC_API_URL` at your machine's LAN IP and add any browser
origins (e.g. Expo web `http://localhost:8081`) to `CORS_ORIGINS`.

On Windows, `npm run db:local` stopped from outside its terminal can leave `mongod` running on port 27017.
Stop it with Ctrl+C in its own terminal, or end the leftover `mongod` process.

## Scripts

| Script                            | Purpose                                                            |
| --------------------------------- | ------------------------------------------------------------------ |
| `npm run dev`                     | Watch mode with `tsx`, loads `.env` if present                     |
| `npm run build`                   | Compile `src/` to `dist/`                                          |
| `npm start`                       | Run `dist/server.js` (env from the process; `.env` is not loaded)  |
| `npm run lint` / `lint:fix`       | ESLint (typescript-eslint strict, type-checked)                    |
| `npm run format` / `format:check` | Prettier                                                           |
| `npm run typecheck`               | `tsc --noEmit` over src, tests and scripts                         |
| `npm test`                        | Fast suite: unit, HTTP and security tests. No DB, no network       |
| `npm run test:integration`        | Real MongoDB replica set (in-memory, or `MONGODB_TEST_URI` if set) |
| `npm run test:all`                | Both suites                                                        |
| `npm run check`                   | lint + format:check + typecheck + test + build                     |
| `npm run openapi:generate`        | Write `docs/openapi.json` (CI fails if it is stale)                |
| `npm run db:local`                | Docker-free local MongoDB replica set on `127.0.0.1:27017`         |
| `npm run docker:mongo`            | Docker Compose MongoDB replica set on `127.0.0.1:27017`            |

`seed:demo` and `migrate` from AGENTS.md are not implemented yet; they arrive with the first models (Phase 2).

## Configuration

All variables are documented in [.env.example](.env.example) and validated at startup by
[src/config/env.ts](src/config/env.ts). Invalid configuration stops the process, and the error messages name
the variable without echoing its value. Production additionally requires an `https://` `PUBLIC_API_URL`,
`https://` CORS origins only, API docs off, and a webhook secret whenever RevenueCat is configured. Enabling
AI requires a key, a model and a budget greater than 0.

Secrets belong in the deployment secret store (Render dashboard / GitHub secrets), never in git, logs or the
mobile `EXPO_PUBLIC_*` config.

## Project layout

```
src/
  app.ts              testable Express app factory (no listen, no env reads)
  server.ts           startup, MongoDB connect, graceful shutdown (SIGTERM/SIGINT)
  container.ts        dependency wiring: mocks in dev/test, fail-closed adapters in production
  config/             Zod env schema -> typed AppConfig
  database/           MongoDB connection layer (dedicated Mongoose connection, ping)
  middleware/         request ID, access log, Helmet/CORS, rate limit, validation, errors
  lib/                logger (redaction), AppError, envelopes, clock, timeouts
  openapi/            OpenAPI registry + document assembly
  modules/            feature modules (see src/modules/README.md)
  integrations/       provider ports + mocks: revenuecat, openai (AI), storage, expo (push)
tests/
  unit/ integration/ security/ fixtures/ helpers/
docs/                 decisions.md, openapi.json (generated)
scripts/              generate-openapi.ts, local-mongo.ts
render.yaml           Render Blueprint (deploy target)
```

## API conventions

- Versioned base `/api/v1`. Health probes are unversioned.
- Success: `{ "data": ..., "meta"?: {...} }`. Error: `{ "error": { "code", "message", "details"?, "requestId" } }`.
- Status codes: 400 validation, 401, 403, 404 (also for hidden resources), 409, 413, 422 domain state,
  429 with `Retry-After`, 503 dependency or feature unavailable.
- Every response carries `X-Request-Id`. Clients may send one (8–64 chars of `[A-Za-z0-9._-]`).
- Bodies: JSON only, 100 kB default limit. Routes validate with `z.strictObject`, which rejects unknown keys,
  `$` operators and mass assignment. The actor always comes from the session.

## Testing

```bash
npm test                  # fast suite
npm run test:integration  # real replica set; first run downloads a mongod binary
```

Tests use **fictional fixtures only** (`tests/fixtures/fictional.ts`, `.test` email domains, `mock:` tokens)
and mocked providers. Nothing calls RevenueCat, OpenAI, Expo or storage.

## Docker (local / portability)

```bash
docker compose up -d mongo                # MongoDB replica set only
docker compose --profile api up --build   # + API container on localhost:5000
docker compose --profile redis up -d      # optional Redis (unused in Phase 1)
docker build -t api-blinger .             # multi-stage, non-root runtime, HEALTHCHECK on /health/live
```

Render deploys with its native Node runtime, not this image.

## CI/CD

`.github/workflows/ci.yml` runs on every push to `main` and on pull requests with read-only permissions. Jobs:

- lint, format, typecheck, tests, build and the OpenAPI drift check
- the MongoDB integration suite
- a Docker image build (not pushed)
- on `main` only, after the first two pass: **deploy to Render** via `RENDER_DEPLOY_HOOK_URL`

The deploy hook URL is the only secret CI uses.

## Deploy (Render)

`render.yaml` is a Render Blueprint for the `api-blinger` web service: Node 24 runtime, region `frankfurt`,
health check `/health/ready`, and auto-deploy **off**. On `main`, once checks and integration tests pass, CI
POSTs to the `RENDER_DEPLOY_HOOK_URL` repository secret. If that secret is missing, the job fails on purpose.

One-time setup (not done yet; each step needs your accounts and approval):

1. **Production MongoDB.** Render has no managed MongoDB, so use a MongoDB Atlas cluster in an EU region
   (e.g. Frankfurt). Every Atlas tier is a replica set, which this service requires. Create a least-privileged
   database user for this service only. Render's free plan has no static outbound IPs, so the Atlas IP access
   list would need `0.0.0.0/0` (TLS and credentials still apply). Use a Render plan with static outbound IPs
   or private networking before real user data.
2. In Render, go to **New → Blueprint** and select this repo. It reads `render.yaml`.
3. Set the secret env vars in the Render dashboard:
   - `MONGODB_URI`: the Atlas `mongodb+srv://` string, with a dedicated database such as `blinger_prod`
   - `PUBLIC_API_URL`: the `https://…onrender.com` URL or a custom domain
   - `CORS_ORIGINS`: leave empty unless a browser client needs it (the native app does not)
4. Copy **Settings → Deploy Hook** into the GitHub repo secret `RENDER_DEPLOY_HOOK_URL`.

`TRUST_PROXY=1` assumes Render's single load balancer. After the first deploy, confirm that rate limiting keys
on the client IP rather than the proxy's. Production config fails closed: integrations without a real adapter
return "not configured", AI is off, and API docs are disabled. The free plan sleeps when idle, so upgrade
before launch. The in-memory rate-limit store suits a single instance only.

## Safety and scope

Render is the chosen host, but no service has been created and nothing has been deployed. No paid services,
live AI calls or production subscriptions are configured. Those need explicit approval. AGENTS.md §3, §8 and
§13 set the gates before any real user data or production launch.
