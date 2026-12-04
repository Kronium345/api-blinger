# Modules

api-blinger is a **modular monolith**. Each feature lives in `src/modules/<name>/` and owns its full slice:

| File                   | Responsibility                                                                      |
| ---------------------- | ----------------------------------------------------------------------------------- |
| `<name>.routes.ts`     | Express router; mounts validation (`validate()` with `z.strictObject`) and handlers |
| `<name>.controller.ts` | Translate HTTP ↔ service calls; derive the actor from the session, never the body   |
| `<name>.service.ts`    | Business rules and invariants; receives dependencies by injection                   |
| `<name>.repository.ts` | Persistence only (Mongoose models bound to the injected connection)                 |
| `<name>.schemas.ts`    | Zod request/response schemas (also used for OpenAPI)                                |
| `<name>.openapi.ts`    | Registers paths in the OpenAPI registry; add it to `src/openapi/document.ts`        |
| `tests/...`            | Unit tests for the service; integration/security tests for routes                   |

Rules: modules talk to each other through services, never another module's repository. External systems are
reached only through ports in `src/integrations/*` (one owner per provider, e.g. RevenueCat).

Implemented (Phase 1): `health`, `meta`, `auth` (identity-provider port only).

Planned per AGENTS.md: auth, users, profiles, preferences, discovery, common-ground, likes, matches, icebreakers,
conversations, messages, date-planner, subscriptions, ai, usage, uploads, notifications, reports, blocks,
moderation, privacy, admin. Folders are created when a module gains real code, not before.
