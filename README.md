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
| `npm run db:indexes`              | Create collections and indexes (production has `autoIndex` off)    |
| `npm run outbox:replay [type]`    | Re-queue dead-lettered background jobs                             |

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

## Accounts, subscriptions and usage

| Method   | Path                                                                     | Notes                                                                             |
| -------- | ------------------------------------------------------------------------ | --------------------------------------------------------------------------------- |
| `GET`    | `/api/v1/users/me`                                                       | Creates the account on first sign-in; returns the opaque `billingId`              |
| `DELETE` | `/api/v1/users/me`                                                       | Needs a recent sign-in; disables immediately, deletes in the background (202)     |
| `GET`    | `/api/v1/subscriptions/me`                                               | Plus state verified with RevenueCat (cached 5 min); 503 if it can't be determined |
| `POST`   | `/api/v1/subscriptions/sync`                                             | Call after an SDK purchase/restore; re-verifies with RevenueCat; 6/min per user   |
| `GET`    | `/api/v1/usage/me`                                                       | Likes, undo and Spark Coach quotas with UTC `resetAt`, plus capability flags      |
| `POST`   | `/api/v1/ai/profile-coach`, `/ai/conversation-coach`, `/ai/date-planner` | Spark Coach; needs `Idempotency-Key`; date planner is Plus                        |
| `POST`   | `/api/v1/webhooks/revenuecat`                                            | RevenueCat only; `Authorization` must equal `REVENUECAT_WEBHOOK_AUTH`             |

Rules the server enforces:

- **Authentication**: `Authorization: Bearer <access token>`, verified against `AUTH_JWKS_URL` (issuer, audience,
  signature, expiry). Without those settings, development accepts fictional `mock:<subject>` tokens
  (`mock:<subject>:fresh` counts as a recent sign-in) and production refuses sign-in.
- **Billing IDs**: the server generates a random UUID per account and never accepts one from the app. RevenueCat
  is queried with this ID only.
- **Plus switches on only after the server confirms it** with RevenueCat (API v2). Client purchase claims are ignored.
  During a RevenueCat outage, previously verified _unexpired_ Plus is honoured for up to 24 hours. Otherwise premium
  actions fail closed with 503 while free features keep working.
- **Webhooks** are stored together with a durable job in one transaction before the 200 response. Duplicates
  are no-ops. The worker re-reads RevenueCat for every billing ID in the event (including both sides of a
  transfer), so out-of-order delivery converges on the current state. Events for unknown billing IDs are
  quarantined, sandbox and production are kept apart, and `REVENUECAT_ALLOWED_APP_IDS` filters apps.
- **Quotas**: Free gets 25 likes/day and 3 Spark Coach uses/month. Plus gets 75 likes/day, 5 undos/day and
  40 Spark Coach uses/month (at most 8/day). Passes are never metered. Allowance is reserved atomically
  before the work, used only on success, and replayed (not re-charged) for a repeated `Idempotency-Key`.
- **Deletion** tombstones the account, removing provider identity, email and usage data. Pseudonymous billing
  records stay, keyed by billing ID. It does not cancel store subscriptions, and the response says so.

Background jobs (webhook reconciliation, deletion, expired quota leases) run in-process from a MongoDB outbox.
`npm run outbox:replay` re-queues dead-lettered jobs. `npm run db:indexes` creates indexes in production,
where `autoIndex` is off.

### RevenueCat setup

1. In RevenueCat, go to **Project settings → API keys** and create a **v2 secret key** with read permission for
   customer information (customers and subscriptions). Set it as `REVENUECAT_SECRET_API_KEY` (Render dashboard
   or local `.env`, never in git), along with `REVENUECAT_PROJECT_ID` (the `proj…` ID).
2. Generate a random webhook secret (for example `node -e "console.log('Bearer '+require('crypto').randomBytes(32).toString('hex'))"`)
   and set it as `REVENUECAT_WEBHOOK_AUTH`.
3. Go to **Integrations → Webhooks** and add `https://<your-api-host>/api/v1/webhooks/revenuecat`. Set the
   **Authorization header** to exactly the same value, and choose the environment that matches
   `REVENUECAT_ENVIRONMENT`. Send the test event: it should be recorded as `ignored`.
4. The entitlement lookup key must be `blinger_plus`.

Mobile app: call `GET /users/me`, then `Purchases.logIn(billingId)` before purchasing. After a purchase or
restore, call `POST /subscriptions/sync` and use its response. Gate features on `/subscriptions/me` and
`/usage/me`, not on SDK customer info.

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
   - When ready: `AUTH_ISSUER`, `AUTH_AUDIENCE`, `AUTH_JWKS_URL`, and the RevenueCat values (see "RevenueCat setup")
4. Copy **Settings → Deploy Hook** into the GitHub repo secret `RENDER_DEPLOY_HOOK_URL`.

**"Could not connect to MongoDB at startup" on Render.** The log line includes `target.hosts` (never
credentials) and a `hint`. Typical causes:

- `MONGODB_URI` points at `localhost`, `127.0.0.1` or `mongo`, which only exist on your machine
- Atlas **Network Access** doesn't allow Render (add `0.0.0.0/0` on the free plan)
- the wrong database user or password; URL-encode special characters in the password
- `"env":"development"` in the log means the service wasn't created from the Blueprint, so `NODE_ENV=production`
  and the other `render.yaml` values are missing. Add them, or recreate the service via **New → Blueprint**.

`TRUST_PROXY=1` assumes Render's single load balancer. After the first deploy, confirm that rate limiting keys
on the client IP rather than the proxy's. Production config fails closed: integrations without a real adapter
return "not configured", AI is off, and API docs are disabled. The free plan sleeps when idle, so upgrade
before launch. The in-memory rate-limit store suits a single instance only.

## Safety and scope

Render is the chosen host, but no service has been created and nothing has been deployed. No paid services,
live AI calls or production subscriptions are configured. Those need explicit approval. AGENTS.md §3, §8 and
§13 set the gates before any real user data or production launch.
