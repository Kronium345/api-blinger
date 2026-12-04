# Architecture decisions — Phase 1

Status: Phase 1 (Foundation) per AGENTS.md §13. Dated 2026-12-04.

## Stack and versions

| Concern     | Choice                                                                    | Notes                                                                      |
| ----------- | ------------------------------------------------------------------------- | -------------------------------------------------------------------------- |
| Runtime     | Node.js 24 LTS (`.nvmrc`, `engines >=24.11`)                              | Matches local toolchain (24.16). Node 26 is also LTS; move when ready.     |
| Modules     | ESM only (`"type": "module"`, NodeNext)                                   | No CJS mixing.                                                             |
| Language    | TypeScript **6.0.x**, strict                                              | TS 7 is out, but typescript-eslint 8.74 supports `<6.1`. Same as mobile.   |
| HTTP        | Express 5.3                                                               | Async errors propagate to the error handler natively.                      |
| Database    | MongoDB 8.x + Mongoose 9                                                  | Single-node **replica set** everywhere (transactions required).            |
| Validation  | Zod 4                                                                     | Env, requests, AI outputs. OpenAPI via `@asteasolutions/zod-to-openapi` 9. |
| Logging     | Pino 10 + pino-http 11                                                    | JSON lines, redaction list in `src/lib/logger.ts`.                         |
| Security    | Helmet 8, cors, express-rate-limit 8                                      | See below.                                                                 |
| Tests       | Vitest 5, Supertest, mongodb-memory-server                                | Two suites: fast (no DB) and integration (real replica set).               |
| Lint/format | ESLint 10 flat config + typescript-eslint strict-type-checked, Prettier 3 |                                                                            |

Not installed yet (by design, no premature infrastructure): Socket.IO (Phase 3), RevenueCat/OpenAI SDKs
(Phases 5–6), Redis/BullMQ (only if horizontal scale requires it).

## Key decisions

1. **App factory + dependency injection.** `createApp(deps)` takes config, logger, clock, database health and
   providers; `src/server.ts` owns process lifecycle. Tests construct the app with fakes; no globals.
2. **Dedicated Mongoose connection** (`createConnection`) rather than the global default, so models bind to an
   injected connection and tests can run isolated instances. `sanitizeFilter` and `strictQuery` are on globally.
   `autoIndex` is off in production (explicit index scripts instead).
3. **Envelope**: success `{ data, meta? }`; errors `{ error: { code, message, details?, requestId } }`. Unknown
   errors become a generic 500; stacks are logged server-side only.
4. **Health** is unversioned: `/health/live` (no dependencies) and `/health/ready` (MongoDB ping, 2s timeout;
   503 while shutting down so load balancers drain).
5. **Rate limiting** applies to `/api/v1` per IP with draft-8 `RateLimit` headers and `Retry-After`. The store is
   in-memory, which is correct for one instance only. A shared store is required before scaling out.
   Per-user limits attach once authentication exists.
6. **Trust proxy** defaults to `false` and must be set explicitly (`TRUST_PROXY`) behind a proxy, otherwise IP
   rate limits key on the proxy address.
7. **Providers fail closed.** Every integration (identity, storage, RevenueCat, AI, push) is an interface with a
   mock (dev/test, fictional data, no network) and a disabled adapter (production until a real adapter is
   approved). AI is disabled unless `AI_ENABLED=true` with key, model and budget.
8. **Docs**: OpenAPI 3.1 at `/api/v1/openapi.json` and Swagger UI at `/api/v1/docs`, enabled by default outside
   production and refused in production config. `docs/openapi.json` is generated and checked in CI.
9. **Request IDs**: inbound `X-Request-Id` accepted only if `[A-Za-z0-9._-]{8,64}`, otherwise a UUID. Echoed in
   headers, error bodies and access logs. Access logs drop query strings.

## Hosting: Render

Render was chosen as the host, mirroring api-versewood. It uses the native Node runtime via the `render.yaml`
Blueprint in `frankfurt`, with auto-deploy off. CI triggers deploys through `RENDER_DEPLOY_HOOK_URL` only after
checks and integration tests pass. The health check uses `/health/ready`, so a deploy that cannot reach MongoDB
never takes traffic. `TRUST_PROXY=1` covers Render's load balancer. Production MongoDB is expected to be MongoDB
Atlas in an EU region (not provisioned). The in-memory rate-limit store fits a single Render instance; a shared
store is required before scaling to more instances.

## Open conflicts with the mobile app (`blinger`), not yet resolved

The mobile `src/api/http/http-api.ts` was written against an earlier sketch. Nothing in the mobile repo was
changed. These need an explicit, coordinated decision before Phase 2 routes ship:

| Topic          | Mobile today                          | AGENTS.md (implemented here)                                 | Suggested resolution                                                                    |
| -------------- | ------------------------------------- | ------------------------------------------------------------ | --------------------------------------------------------------------------------------- |
| Base path      | `/v1/...`                             | `/api/v1/...`                                                | Mobile sets `EXPO_PUBLIC_API_URL=<host>/api` or updates paths.                          |
| Response shape | Reads payload directly                | `{ data, meta? }` envelope                                   | Mobile unwraps `data` in `request()`.                                                   |
| Error shape    | `error.message`, `error.code`         | Same, plus `requestId`                                       | Compatible. Note that `code` is UPPER_SNAKE here.                                       |
| Own profile    | `GET /v1/me/profile`                  | `GET /profiles/me`                                           | Adopt `/profiles/me`.                                                                   |
| Sign-in        | `POST /v1/auth/:provider { idToken }` | `/auth/register`, `/auth/login` (managed identity preferred) | Decide identity provider. The provider-token exchange fits the `IdentityProvider` port. |
| Sign-out       | `POST /v1/auth/sign-out`              | `POST /auth/logout`                                          | Adopt `/auth/logout`.                                                                   |
| Like/pass body | `{ targetId, decision }`              | `{ targetId, action }`                                       | Pick one name; spec says `action`.                                                      |
| Block          | `POST /v1/blocks { targetId }`        | `POST /blocks`                                               | Compatible apart from the prefix.                                                       |

## Other notes

- `package.json` already listed **bcrypt** and **nodemailer** before Phase 1. They are unused. AGENTS.md §5
  requires **Argon2id** if local auth is chosen, so bcrypt should be removed once the identity decision is made.
  Nodemailer needs an approved email provider. Both were left in place pending your decision.
- Docker Desktop failed to start on the development machine during Phase 1, so the Docker image and compose
  file were written but not built locally. CI builds the image as a portability check; Render deploys use the native Node runtime instead. `npm run db:local` is a Docker-free local replica set.
