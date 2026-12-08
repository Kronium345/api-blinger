# api-blinger

Backend for **Blinger**: _Different roots. Real connections._ An API for the Expo app in the separate `blinger`
repository.

A modular monolith on Node.js 24, Express 5, strict TypeScript 6, MongoDB (Mongoose 9, replica set), Zod 4 and
Pino. The contract is [docs/openapi.json](docs/openapi.json) (generated); the reasoning behind each rule is in
[docs/decisions.md](docs/decisions.md); the moderator runbook is [docs/moderation.md](docs/moderation.md).

> **Status: staging.** Deployed on Render at `https://api-blinger.onrender.com` with `DEPLOY_ENV=staging`: the
> FICTIONAL fixture profiles are served and responses carry `X-Blinger-Environment: staging`. The launch checklist
> (in the app repo, `docs/release-urls.md`) switches it to production and runs `npm run db:unseed`.

## What it does

| Area                  | Summary                                                                                                                                                |
| --------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Sign-in               | Apple and Google ID tokens verified by the server; email + password with 6-digit codes; Blinger sessions                                               |
| Profiles & onboarding | Options list, age check (under 18 is permanent), goals, interests, gender and a private "Show me"                                                      |
| Self-identification   | Optional, under explicit versioned consent, in its own collection; withdrawal hard-deletes it                                                          |
| Discovery & likes     | Two-way audience rule, daily quotas, undo (Plus), received likes                                                                                       |
| Matches & chat        | Break the Ice, polling chat, unmatch and Close kindly, expiry (48 h / 96 h), reply-first cap, ghosting                                                 |
| Photos                | Up to 6, re-encoded with metadata removed, GridFS, signed per-viewer URLs, slot-1 face count (YuNet)                                                   |
| Safety & moderation   | Blocks, reports with evidence, CLI-only moderation (`npm run mod`), suspensions, bans, appeals                                                         |
| Membership            | Blinger Plus verified with RevenueCat; webhooks reconciled through a durable outbox                                                                    |
| Spark Coach           | OpenAI Responses API with moderation, a monthly budget, metered allowances and a supported-country check (IP + store country); off unless `AI_ENABLED` |
| Notifications         | Four fixed, nameless pushes through the Expo Push Service, with per-type switches                                                                      |
| Your data             | `GET /users/me/export` (a ZIP of the member's data, once an hour) and `DELETE /users/me`                                                               |

## Prerequisites

- Node.js **24** (`nvm use` reads `.nvmrc`) and npm 10+
- MongoDB as a **replica set** (transactions are required), either:
  - `npm run db:local`: a persistent single-node replica set from the `mongod` binary that `mongodb-memory-server`
    downloads (data in `.data/mongo`), no Docker needed, or
  - `npm run docker:mongo` with Docker Desktop

## Getting started

```bash
npm ci
cp .env.example .env     # placeholders only; never commit .env
npm run db:local         # in another terminal (or: npm run docker:mongo)
npm run db:seed          # optional: FICTIONAL fixture profiles
npm run dev              # http://localhost:5000
```

| URL                        | What                                         |
| -------------------------- | -------------------------------------------- |
| `GET /health/live`         | Liveness (no dependencies)                   |
| `GET /health/ready`        | Readiness (MongoDB ping), 503 when not ready |
| `GET /api/v1`              | API version info                             |
| `GET /api/v1/openapi.json` | OpenAPI 3.1 contract                         |
| `GET /api/v1/docs`         | Swagger UI (off in production)               |

In development, email codes are printed to the log (`MAIL_TRANSPORT=log`) and `mock:` identity tokens are
accepted. The app's development config points at `http://localhost:5000` (rewritten for the Android emulator and
for phones on the same network).

On Windows, `npm run db:local` stopped from outside its terminal can leave `mongod` running on port 27017; stop it
with Ctrl+C in its own terminal or end the leftover process.

## Scripts

| Script                                 | Purpose                                                               |
| -------------------------------------- | --------------------------------------------------------------------- |
| `npm run dev`                          | Watch mode with `tsx`, loads `.env` if present                        |
| `npm run build` / `npm start`          | Compile to `dist/` / run it (env from the process; `.env` not loaded) |
| `npm run lint` / `lint:fix`            | ESLint (typescript-eslint strict, type-checked)                       |
| `npm run format` / `format:check`      | Prettier                                                              |
| `npm run typecheck`                    | `tsc --noEmit` over src, tests and scripts                            |
| `npm test`                             | Fast suite: unit, HTTP and security tests; no database, no network    |
| `npm run test:integration`             | Real MongoDB replica set (in-memory, or `MONGODB_TEST_URI`)           |
| `npm run test:all`                     | Both suites                                                           |
| `npm run check`                        | lint + format:check + typecheck + test + build                        |
| `npm run openapi:generate`             | Write `docs/openapi.json` (CI fails if it is stale)                   |
| `npm run db:local` / `docker:mongo`    | Local replica set on `127.0.0.1:27017`                                |
| `npm run db:indexes`                   | Create collections and indexes (production has `autoIndex` off)       |
| `npm run db:seed` / `db:unseed`        | Add / remove the FICTIONAL fixture profiles                           |
| `npm run outbox:replay [type]`         | Re-queue dead-lettered background jobs                                |
| `npm run mod -- <command> --as <name>` | Moderation queue and actions (see `docs/moderation.md`)               |
| `npm run photos:hide -- <id>`          | Take one photo down                                                   |
| `npm run photos:check-faces`           | Backfill the slot-1 face check                                        |
| `npm run faces:eval`                   | Tune face detection on a local, consented folder                      |
| `npm run geo:update`                   | Download the DB-IP country file for the Spark Coach region check      |
| `npm run matches:expire`               | Sweep every match past its deadline                                   |
| `npm run ghosting:flags`               | List members flagged for repeated ghosting                            |

## Configuration

Every variable is documented in [.env.example](.env.example) and validated at startup by
[src/config/env.ts](src/config/env.ts). Invalid configuration stops the process; messages name the variable
without echoing its value. The main groups:

- **Server:** `NODE_ENV`, `DEPLOY_ENV` (`staging` serves fixtures), `PORT`, `PUBLIC_API_URL`, `CORS_ORIGINS`,
  `TRUST_PROXY`, rate-limit and timeout settings, `API_DOCS_ENABLED`
- **Database:** `MONGODB_URI`, `MONGODB_AUTO_INDEX`
- **Sessions and sign-in:** `ACCESS_TOKEN_SECRET`, `REFRESH_TOKEN_PEPPER`, `APPLE_AUDIENCES`, `GOOGLE_CLIENT_IDS`,
  `MAIL_TRANSPORT`, `EMAIL_USER`, `EMAIL_APP_PASSWORD`, `MAIL_FROM`, `REVIEW_EMAIL`, `REVIEW_PASSWORD`
- **Welcome email (plan 19):** `QSTASH_URL`, `QSTASH_TOKEN`, `QSTASH_CURRENT_SIGNING_KEY`, `QSTASH_NEXT_SIGNING_KEY`,
  `WELCOME_EMAIL_ENABLED`, `WELCOME_EMAIL_LOGO_URL` (QStash needs a public https `PUBLIC_API_URL`; otherwise the email is
  sent directly)
- **Photos and safety:** `PHOTO_URL_SECRET`, `PHOTO_DEFAULT_STATUS`, `FACE_CHECK`, `MODERATION_HASH_SECRET`,
  `SAFETY_RETENTION_DAYS`, `MATCH_FIRST_MESSAGE_HOURS`, `MATCH_INACTIVE_HOURS`, `MATCH_EXPIRY_STARTS_AT`
- **Billing:** `REVENUECAT_SECRET_API_KEY`, `REVENUECAT_PROJECT_ID`, `REVENUECAT_WEBHOOK_AUTH`,
  `REVENUECAT_ENVIRONMENT`, `REVENUECAT_ALLOWED_APP_IDS`
- **Spark Coach:** `AI_ENABLED`, `OPENAI_API_KEY`, `OPENAI_MODEL`, `AI_MONTHLY_BUDGET` (US dollars, above 0 when
  enabled), `AI_PRICE_INPUT_PER_M`, `AI_PRICE_OUTPUT_PER_M`; regions: `AI_REGION_CHECK`, `AI_BLOCKED_COUNTRIES`,
  `AI_REGION_TEST_IP`, `GEOIP_DB_PATH`
- **Push:** `PUSH_PROVIDER`, `EXPO_ACCESS_TOKEN`

Production also requires an `https://` `PUBLIC_API_URL`, `https://` CORS origins only, API docs off and the secrets
above. Secrets belong in the Render dashboard or GitHub secrets, never in git, logs or the app's `EXPO_PUBLIC_*`
config.

## API

Base `/api/v1`; health probes are unversioned. Every route, with its request and response shapes, is in
`docs/openapi.json`.

| Area          | Routes                                                                                                                        |
| ------------- | ----------------------------------------------------------------------------------------------------------------------------- |
| Auth          | `POST /auth/{provider}`, `/auth/email/*` (signup, confirm, signin, forgot, reset), `/auth/refresh`, `/auth/logout`            |
| Account       | `GET` and `DELETE /users/me`, `GET /users/me/export`                                                                          |
| Profile       | `GET /profiles/options`, `GET` and `PUT /profiles/me`, `POST /profiles/me/age-check`                                          |
| Consent       | `GET /me/consents`; `GET`, `PUT` and `DELETE /me/self-identification`                                                         |
| Photos        | `/profiles/me/photos` (list, upload, order, delete), `GET /photos/{photoId}/{size}`                                           |
| Discovery     | `GET /discovery`, `POST /likes`, `GET /likes/received`, `POST /likes/undo`                                                    |
| Matches       | `GET /matches`, `/matches/unread-count`, `/matches/habits`, `/matches/{matchId}` and its messages, icebreaker, unmatch, close |
| Safety        | `/blocks`, `POST /reports`, `GET /moderation/me`, notice seen, `POST /moderation/appeals`                                     |
| Membership    | `GET /subscriptions/me`, `POST /subscriptions/sync`, `GET /usage/me`, `POST /webhooks/revenuecat`                             |
| Spark Coach   | `POST /ai/profile-coach`, `/ai/conversation-coach`, `/ai/date-planner` (Plus)                                                 |
| Notifications | `PUT` and `DELETE /notifications/device`, `GET` and `PUT /notifications/preferences`                                          |

Conventions:

- Success `{ "data": ..., "meta"?: {...} }`; error `{ "error": { "code", "message", "details"?, "requestId" } }`.
  Clients branch on `error.code` (`QUOTA_EXCEEDED`, `REAUTH_REQUIRED`, `RATE_LIMITED`, …).
- 400 validation, 401, 403, 404 (also for anything hidden, such as a blocked pair), 409, 413, 422, 429 with
  `Retry-After`, 503 when a dependency or feature is unavailable.
- Every response carries `X-Request-Id`. Bodies are JSON (100 kB default) except photo uploads (multipart) and
  the export (ZIP). Routes validate with `z.strictObject`; the actor always comes from the session. Metered or
  retry-prone writes take an `Idempotency-Key`.
- Deletion and export need a sign-in from the last 10 minutes (`REAUTH_REQUIRED`).

## Project layout

```
src/
  app.ts            Express app factory (no listen, no env reads)
  server.ts         startup, MongoDB connect, graceful shutdown
  container.ts      dependency wiring: mocks in dev/test, real adapters when configured
  config/           Zod env schema -> typed AppConfig
  database/         connection, model registry, indexes
  middleware/       request ID, access log, Helmet/CORS, rate limit, auth, validation, errors
  lib/              logger (redaction), AppError, envelopes, clock
  openapi/          registry and document assembly
  modules/          ai, auth, consent, health, matches, matching, meta, moderation, notifications,
                    photos, profiles, safety, subscriptions, usage, users, webhooks
  integrations/     openai, revenuecat, expo (push), storage, each with a mock
models/             YuNet face detection model (MIT, see LICENSE-yunet)
data/               DB-IP country file (downloaded by geo:update, not committed; CC BY 4.0)
scripts/            the CLI tools listed above
tests/              unit/ integration/ security/ fixtures/ helpers/
docs/               decisions.md, moderation.md, openapi.json
render.yaml         Render Blueprint
```

Background work (RevenueCat reconciliation, deletion, pushes, expired quota leases) runs in-process from a MongoDB
outbox. There is no separate scheduler: match expiry is applied whenever matches are read or a like is made.

## Testing

```bash
npm test                  # fast suite
npm run test:integration  # real replica set; the first run downloads a mongod binary
```

Tests use **FICTIONAL data only** (`mock:` tokens, `.test` email domains, invented profiles) and mocked providers.
Nothing calls RevenueCat, OpenAI, Expo, Gmail or storage. On a low-memory machine add `--maxWorkers=1`.

## CI/CD and deploy

`.github/workflows/ci.yml` runs on pushes to `main` and on pull requests: lint, format, typecheck, tests, build, the
OpenAPI drift check, the MongoDB integration suite and a Docker image build (not pushed). On `main`, once those
pass, it calls the `RENDER_DEPLOY_HOOK_URL` secret to deploy.

`render.yaml` describes the Render web service (Node 24, Frankfurt, health check `/health/ready`, auto-deploy off).
Secrets are set in the Render dashboard; MongoDB is an Atlas replica set in an EU region. Render's free plan sleeps
when idle, so the first request after a pause is slow and pushes due during the sleep go out when it wakes. Move to
a paid plan with static outbound IPs before real member data.

**"Could not connect to MongoDB at startup" on Render.** The log includes `target.hosts` (never credentials) and a
hint. Usual causes: `MONGODB_URI` points at `localhost`; Atlas Network Access doesn't allow Render; a wrong user or
an un-encoded special character in the password; or `"env":"development"` in the log, meaning the service wasn't
created from the Blueprint.

## Docker (optional)

```bash
docker compose up -d mongo                # MongoDB replica set only
docker compose --profile api up --build   # plus the API on localhost:5000
docker build -t api-blinger .             # multi-stage, non-root, HEALTHCHECK on /health/live
```

Render uses its native Node runtime, not this image.

## Privacy and safety

The rules the code enforces are in `docs/decisions.md`. In short: self-identification, "Show me", photos, chat
messages and Break the Ice answers are never used for ranking, AI, analytics, logs or notifications beyond what each
feature states; logs carry ids, sizes and token counts only; moderation is done by people through the CLI, with an
appeal for every decision.
