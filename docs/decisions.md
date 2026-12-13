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

Not installed yet (by design, no premature infrastructure): Socket.IO (Phase 3), the RevenueCat SDK
(Phase 5; the REST API is called directly), Redis/BullMQ (only if horizontal scale requires it). The `openai`
SDK (Apache-2.0) is installed for Spark Coach (plan 16).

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
   approved). AI is disabled unless `AI_ENABLED=true` with a key and a budget (plan 16: then OpenAI in any
   environment; tests inject the mock).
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

## Sessions and sign-in (decided 2026-12-04)

- **api-blinger issues its own sessions.** `POST /api/v1/auth/:provider { idToken }` verifies a Sign in with Apple
  or Google ID token against the provider's published keys (`jose` remote JWKS: signature, issuer, audience,
  expiry). Audiences: `APPLE_AUDIENCES` (iOS bundle ID) and `GOOGLE_CLIENT_IDS` (the OAuth web client ID the app
  uses for native sign-in). The user is found or created by `(oidc:<provider>, subject)`; the subject is never the
  billing ID, and only a provider-verified email is stored (restricted field).
- **Access token:** HS256 JWT signed with `ACCESS_TOKEN_SECRET`, 15 minutes, `sub` = internal user ID, `auth_time` =
  the last real sign-in. Only this API signs and verifies it, so a shared secret is enough (no JWKS to publish).
- **Refresh token:** 32 random bytes, stored only as an HMAC with `REFRESH_TOKEN_PEPPER`, 30 days, single use. Each
  refresh rotates it inside a family; presenting an already-rotated token revokes the whole family (theft
  detection). `POST /auth/logout` ends the family. Account deletion revokes all of a user's sessions.
- **Re-auth:** refreshes keep `auth_time`, so `DELETE /users/me` (needs `auth_time` within 10 minutes) requires a
  fresh provider sign-in, not just a refresh.
- **Environments:** without both secrets, development and test use random per-process values; production refuses
  sign-in (503). FICTIONAL `mock:<provider>:<id>` ID tokens (and `mock:<subject>` access tokens) are accepted
  outside production only. An external OIDC issuer (`AUTH_ISSUER`/`AUDIENCE`/`JWKS_URL`) can still be configured
  and is tried after Blinger's own tokens.
- **bcrypt** stays unused: there are no passwords.

## Discovery, likes and safety (decided 2026-12-04)

- Profiles are keyed by user ID and hold what other members may see (age, coarse area, goals, interests,
  prompt) plus the private `birthDate`. Production never serves `isFixture` profiles; `npm run db:seed`
  refuses production. Onboarding now exists (next section); moderation does not yet.
- `GET /discovery` excludes self, decided profiles and blocks in both directions; 10 a page (20 with
  `expandedCuratedQueue`). The `$nin` exclusion list grows with decisions: fine for the pilot, revisit with a
  precomputed queue before scale.
- `POST /likes` is one decision per pair. Likes reserve then commit the daily quota; passes are never metered. A
  like is saved before checking for the reciprocal like, so of two simultaneous likes at least one sees the
  other; the unique `(userA, userB)` index makes the match exactly once.
- `POST /likes/undo` (Plus) removes the latest decision only if it is a pass whose target is still showable and
  not blocked; refused undos are not charged.
- `GET /likes/received` gives everyone the count; the list needs `incomingLikesList`.
- Blocks end any match and hide both members everywhere; reports are stored (`open`) for moderation and also
  block. Reports outlive account deletion for the safety retention period; decisions and blocks do not.
- `/subscriptions/me` includes `catalog` (both plans' limits and capabilities from `plans.ts`).

The earlier conflicts table with the mobile app is resolved: the app now uses `/api/v1`, the `{ data }` envelope,
`/profiles/me`, `/auth/:provider`, `/auth/refresh`, `/auth/logout { refreshToken }` and `{ targetId, action }`.

## Profiles, consent and self-identification (decided 2026-12-04)

- **Onboarding** ends with `PUT /profiles/me`, which creates the profile, records the Terms version accepted
  (`agreements`, a contract, not consent) and moves the user from `pending` to `active` in one transaction.
  Discovery and likes return 409 `PROFILE_REQUIRED` until then. Spark Coach is not gated (it is metered and the
  app only offers it after onboarding).
- **Age:** the birth date is self-declared, stored only on the profile (`select: false`), returned only to its
  owner, and locked after creation (`DOB_LOCKED`; changes go through support). Others see an age worked out on
  each read with the UK date (29 February birthdays count on 1 March). Under 18: 403 `UNDERAGE`, eligibility is
  set to `failed`, and the account can never finish onboarding. **A self-declared DOB is not proof of age;
  proportionate age assurance is still an open release gate.**
- **Area:** a server list of UK town and city centres (`profile-options.ts`). The app finds the nearest on the
  device and sends only the `areaId`; coordinates are never sent or stored.
- **Interests:** 3–10 from the curated list, of which up to 3 can be the member's own tags.
- **Text checks (stopgap, not moderation):** names, bios, prompt answers and custom tags are refused if they
  contain links, @handles, phone numbers or blocklisted words (`text-guards.ts`): `INVALID_TEXT` /
  `INVALID_INTEREST`. **Risk:** custom tags and bios are unmoderated until the moderation plan; reports from
  cards are the only other control.
- **Self-identification** (special category data, UK GDPR Article 9(2)(a) explicit consent): optional, never
  required for anything. Stored only in `self_identifications`, keyed by user, with the consent it was given
  under; only the owner can read it. ISOLATION: no module but consent and account deletion may touch it
  (enforced by `tests/unit/self-identification-isolation.test.ts`), so it is never shown, matched, ranked,
  logged (`*.identities` redacted), or sent to AI, analytics or notifications. Withdrawal hard-deletes the
  answer at once and stamps `withdrawnAt` on the consent; saving again creates a new consent. It has **no
  product use yet**; a DPIA and qualified legal review are required before real members use it.
- **Deletion:** requesting deletion removes self-identification immediately; the deletion job removes the
  profile, agreements and consent records. Nothing is kept after deletion except pseudonymous billing records
  and reports (as before).

## Matches and Break the Ice (decided 2026-12-04)

- `GET /matches` lists active matches only, newest first (30 a page, cursor `<createdAt ms>-<matchId>`), skipping
  profiles that are no longer showable. A match the caller isn't in, an ended match and a blocked pair all return the
  same 404, so nothing is disclosed. Matches are free for everyone.
- **Unmatch** (`POST /matches/:id/unmatch`) ends the match for both members at once (`endedReason: 'unmatched'`),
  silently and permanently: both likes stay recorded, so neither reappears in the other's discovery. Idempotent.
- **Break the Ice**: one question per match, picked from `ICEBREAKER_PROMPTS` by a hash of the match id and saved on
  the match on first use. One answer per member (`IcebreakerResponse`, unique `(matchId, memberId)`), 1–300 characters,
  checked like profile text (`INVALID_TEXT`), never edited (`409 ALREADY_ANSWERED`; a retry with the same text is
  accepted). The other member's answer is returned only once both have answered; before that only `theyAnswered`.
  Skipping is client-side only.
- **Retention**: answers are hard-deleted when a match ends (unmatch, block, report, account deletion). On a report,
  the reported member's answer is copied into `Report.evidence` first, only if both had answered (the reporter had
  seen it). Answers are never used for discovery, analytics, notifications, logs or AI.

## Chat (decided 2026-12-04)

- **Who and what:** any active match can message straight away (Break the Ice is never a gate). Free and unmetered,
  never gated by Blinger Plus. Text only, 1–1000 characters after trimming. A match the actor isn't in, an ended match
  and a blocked pair are the same 404 for reading and sending.
- **Text checks** (`isAcceptableChatText`): links and the blocklist are refused (`400 INVALID_TEXT`); phone numbers and
  handles are allowed, since swapping contacts with a match is normal. The app shows a safety tip instead. Stopgap
  until moderation exists.
- **Limits:** at most 10 messages in a row before the other member replies (`429 MESSAGE_LIMIT`) and 20 a minute
  per sender. Chat reads (`GET /matches`, `/matches/unread-count`, `/matches/:id/messages`) are limited per member
  (90 a minute) and skip the shared per-IP limiter, so members behind one carrier or office address don't use up
  each other's allowance. In-memory stores, so this assumes the single Render instance.
- **Delivery:** polling, no WebSocket (the app polls an open chat every 4 s, the list every 20 s and the badge every
  30 s, foreground only). `after` returns only newer messages. Socket.IO is a separate, later decision.
- **Retry-safe:** each message carries an app-chosen `clientId`; a unique index on `(matchId, senderId, clientId)`
  stores a retry once.
- **Read state:** `Match.readAt[memberId]` is updated when a member reads the chat and is used only for their own
  unread marker and the tab badge count. There are no read receipts or typing indicators: the other member never
  learns whether a message was read.
- **List order:** `Match.lastActivityAt` (set when the match is made and on every message) with a denormalised
  `lastMessage` preview (120 characters). Older matches are backfilled from `createdAt` by `syncIndexes`.
- **Retention:** messages are hard-deleted when the match ends (unmatch, block, report, account deletion; deletion
  also removes the member's own messages). A report with `messageId` first copies that message and up to 10 before it
  (both sides, labelled reporter/reported) into `Report.evidence.messages`, kept for the safety retention period.
- **Never used elsewhere:** message text is never sent to AI, analytics, notifications or logs (the new-message push is a fixed, nameless text; the access log records
  method, path and status only; the report log records how many messages were kept, never their text).
- **Not built:** media, reactions, editing or unsending, automated moderation. (Moderator tools: plan 14; message push: plan 15.)

## Other notes

- `package.json` already listed **bcrypt** and **nodemailer** before Phase 1. They are unused (sessions use
  provider sign-in, no passwords). Nodemailer needs an approved email provider. Both were left in place pending
  your decision to remove them.
- Docker Desktop failed to start on the development machine during Phase 1, so the Docker image and compose
  file were written but not built locally. CI builds the image as a portability check; Render deploys use the native Node runtime instead. `npm run db:local` is a Docker-free local replica set.

## Profile photos (decided 2026-12-04)

- **Storage:** MongoDB GridFS bucket `photos` (private, same database; no new paid service). Metadata in `photo_records`. `PhotoStorage` is an interface so a private S3/R2 bucket can replace GridFS later without route changes.
- **Upload:** `POST /api/v1/profiles/me/photos`, multipart field `photo`, multer memory storage (never written to disk), 10 MB, JPEG/PNG/WebP/HEIC/HEIF only; Idempotency-Key required (a retry returns the stored photo). Up to 6 photos (`409 PHOTO_LIMIT`), 20 uploads an hour per member, finished profile required.
- **Processing:** sharp decodes (non-images → `INVALID_IMAGE`; under 400 px on a side → `IMAGE_TOO_SMALL`), applies EXIF orientation, re-encodes as JPEG q82 at most 1600 px plus a 400 px square thumbnail. All metadata (EXIF incl. GPS, XMP, ICC) is removed. Never enlarged.
- **Serving:** profile views carry `photos[{id,url,thumbUrl,alt}]` with paths signed by HMAC-SHA256 (`PHOTO_URL_SECRET`) over photo, size, expiry and viewer; about 1 hour (rounded to the quarter hour so URLs are cacheable). `GET /api/v1/photos/:id/:size` needs no bearer token; it re-checks that the photo is visible, the profile is showable and no block exists either way (404), and refuses tampered or expired links (403). `Cache-Control: private, max-age=3600`. Without a secret in production, photos are omitted and uploads return 503.
- **Moderation (plan 14):** photos stay visible on upload (`PHOTO_DEFAULT_STATUS=visible`, owner's decision) and enter the review queue (`reviewedAt: null`; `npm run mod -- photos` / `photos-ok`; removal with `mod -- remove --photo`). A report copies the reported member's photo ids into `Report.evidence.photoIds` and marks them retained; `npm run photos:hide -- <photoId>` still takes a photo down at once. `PHOTO_DEFAULT_STATUS=pending` remains the switch to pre-review.
- **Deletion:** deleting a photo removes its files immediately unless it is report evidence (then hidden and kept for the safety retention period). Account deletion removes all photos the same way.
- **Never** used for discovery ranking, matching, AI, analytics, or any inference about a person (ethnicity, age, attractiveness, identity); logs carry ids and sizes only, never signed URLs. The one automated check is the main photo face count below.

## Main photo face check (decided 2026-12-05, plan 12)

- **Rule:** photo 1 (the main photo) must show exactly one clear face; photos 2–6 accept anything. Checked on upload into slot 1 (a member with no photos), on a reorder that changes photo 1, and when a photo is promoted. Owner's decision.
- **Detector:** YuNet (OpenCV Zoo `face_detection_yunet_2023mar.onnx`, MIT, copyright Shiqi Yu; `models/`, SHA-256 in `models/README.md`) on `onnxruntime-node`, CPU, inside this service (no separate service, no third-party API, no check on the phone). Behind the `FaceCounter` interface (`src/modules/photos/face-counter.ts`); decoding in `yunet-decode.ts`. The model loads on first use and stays loaded; one inference at a time; about 140 MB peak for the whole process in the evaluation script.
- **Detection only:** counts faces, never recognises anyone. A face counts when its score is ≥ 0.8 and its box is ≥ 3% of the photo (`config.photos.faceCheck`); smaller or uncertain faces (people far behind, posters) are ignored. Only the verdict is stored: `photo_records.faceCheck` = `solo | none | multiple | unchecked`. No crops, boxes, landmarks or templates are kept or logged. It can't confirm the face is the member's own.
- **Refusals:** `422 MAIN_PHOTO_FACE` with `details.found` `none` or `multiple`; a refused upload stores nothing. If the model can't run: `503 FACE_CHECK_UNAVAILABLE` for a main photo, and a photo for slots 2–6 is stored `unchecked` (checked again if it is ever moved to slot 1).
- **Main photo removed** (delete, operator takedown, or found not solo by the backfill): the first `solo` photo moves to slot 1, the rest keep their order. If none is `solo`, other members get no photos (the app shows art) until the member adds or moves one; the owner still sees all. `unchecked` photos (from before the check) count as allowed until checked; `npm run photos:check-faces` backfills them, one at a time, and is safe to re-run.
- **Visibility:** `faceCheck` goes only to the owner (`GET /profiles/me/photos`), never in profile views; never used for discovery, ranking, matching, AI or analytics.
- **Switch:** `FACE_CHECK=off` skips the check (every photo `unchecked`, any photo can be photo 1), only for machines that can't load the model. On by default and in `render.yaml`.
- **Fairness:** thresholds are tuned with `npm run faces:eval -- <folder> [--labels labels.csv]` on a consented, varied local set before launch, and there must be no noticeable gap between groups. The photos are never committed or uploaded; results are recorded as counts only.

## Age assurance (decided 2026-12-11, plan 22)

- **Why:** the self-declared birth date isn't proof of age. The backend decides, from free signals, who must prove
  they're 18+ with a photo-ID check (ID document + liveness + 1:1 face match) through Didit. Owner's choices: no
  selfie age estimate; existing members are asked only if the rules flag them.
- **Modes:** `AGE_ASSURANCE_MODE=off|risk|everyone`; production refuses `off` and needs `DIDIT_API_KEY`,
  `DIDIT_WEBHOOK_SECRET`, `DIDIT_WORKFLOW_ID` and `AGE_CHECK_MONTHLY_BUDGET` > 0. `everyone` is the switch if the
  lawyer says flagged-only checks aren't enough. Development and test default to `off`; without Didit values a mock
  provider is used outside production.
- **Rules** (`decideAgeAssurance`, `age-assurance.rules.ts`): store signal under 18 → `blocked`; `everyone` mode,
  a moderator request, an open `underage` report, or a declared age under `AGE_CHECK_UNDER` (25) → `check_required`;
  otherwise `not_required`. Never undone by the rules: `passed` (only a moderator's `age-recheck` sends it back),
  `underage`, `pending`, `needs_review`, `blocked`; a required check stays required until passed. Run when a profile
  is saved, on an underage report, on `POST /age-assurance/signal`, on a member's first restricted request if never
  assessed, and by `npm run age:reassess`.
- **Signals:** declared age, the store's age range (Apple Declared Age Range / Play Age Signals, sent by the app as
  `adult|under18|unknown`, used once and not stored), underage reports, moderator requests. Never photos, names,
  area, self-identification, "Show me", messages, Coach input or anything inferred from appearance or behaviour.
- **Check outcome** (re-read with `GET /v3/session/{id}/decision/`, never from the app or a webhook body): an ID
  under 18 → `underage` (permanent, `adultEligibility.failed`); approved and the ID's date of birth equals the
  declared one → `passed`; approved but different (or unreadable) → `needs_review` for a person (`mod queue` group
  `age`, `mod age-decide --pass|--underage|--retry`); declined, abandoned or expired → `check_required` again.
- **Restricted until cleared:** discovery, likes, undo, received likes, matches, match views and chat
  (`403 AGE_ASSURANCE_REQUIRED`, or `403 UNDERAGE`); the profile is hidden from others (`profiles.ageHold`).
  Never restricted: report, block, unmatch, Close kindly, account, deletion, export, notifications, legal, support.
- **Stored:** `users.ageAssurance` = status, reason, method, decidedAt, decidedBy, an opaque `ref` (Didit's
  `vendor_data`, never the user id), the open session id and counters. Never the ID, selfie, the date on the ID,
  the estimated age or the store signal. The provider session is deleted (`privacy_erasure`) as soon as a result is
  recorded, except `needs_review` (deleted when the moderator decides); Didit's retention is set to 1 month as the
  backstop, with model training off. Account deletion deletes the session and the record; the export shows only
  status, reason, method and date.
- **Cost guard:** 3 new checks a UTC day and 6 in total per member (`429`, then support); resuming an unfinished
  check is free (Didit reuses it). `AGE_CHECK_MONTHLY_BUDGET` × `AGE_CHECK_PRICE` (0.33) per check started, counted
  in `age_check_spend`; when reached, new checks get `503` "try again tomorrow" and nobody is let through.
- **Webhook:** `POST /api/v1/age-assurance/webhook`, before the JSON parser; HMAC-SHA256 of the raw body
  (`X-Signature`, or `X-Signature-Previous` during a secret rotation), `X-Timestamp` within 300 s. The app also polls
  `GET /age-assurance/me`, which re-reads a pending check at most every 5 seconds, so a missed webhook isn't fatal.
- **App Review:** `npm run age:pass-review` marks `REVIEW_EMAIL`'s account as passed (a person's action, never a
  skipped check).

## Email and password accounts (decided 2026-12-05, plan 11; replaces code-only email sign-in)

- **Sign-up:** `POST /auth/email/signup { email, password }` is always `202 { sent: true }`. A new address gets a 6-digit code; an address with an account gets an "already registered" email instead (no enumeration). `POST /auth/email/signup/confirm { email, code }` creates the account and returns a session. Until then only the pending code record exists (`email_codes`, TTL 10 minutes, holding the bcrypt hash in `pendingPasswordHash`).
- **Passwords:** 10–128 characters, not trimmed, no other rules. bcryptjs cost 12 (4 in tests) in `users.passwordHash` (`select: false`, removed on deletion). Never logged or returned.
- **Sign-in:** `POST /auth/email/signin { email, password }`. Wrong password and unknown address both give `401 INVALID_CREDENTIALS`; unknown addresses are checked against a dummy hash so timing doesn't reveal accounts. 10 wrong passwords for one address in 15 minutes → `429 TOO_MANY_ATTEMPTS` (`email_failures`, TTL), plus 30 per IP per 15 minutes and the auth limiter.
- **Reset:** `POST /auth/email/forgot { email }` is always 202; only an existing email account gets a code. `POST /auth/email/reset { email, code, password }` sets the password, revokes every refresh session for the account and returns a new session. Codes are purpose-bound (`signup`/`reset`), single use, 10 minutes, 5 tries, one per address, same send limits (3 per 15 minutes, 10 per hour).
- **Identity:** `providerIssuer: 'email'`, `providerSubject` = HMAC of the normalised address (trimmed, lower-cased). Accounts made by plan 10's code sign-in have no password and set one through Forgot password. No linking with Apple or Google accounts.
- **Delivery:** Gmail through nodemailer, as in api-oq-agile-athletes (`service: 'gmail'`, `EMAIL_USER` + `EMAIL_APP_PASSWORD`, a Google app password; setting both turns it on, `MAIL_TRANSPORT=gmail` makes it explicit, `log` prints mail in development and is refused in production). Members see that Gmail address, and Gmail's daily limits apply: move to a transactional provider on a Blinger domain before launch. Without a mailer in production, sign-up and forgot return 503 (sign-in still works).
- **App Review:** `REVIEW_EMAIL` + `REVIEW_PASSWORD` (10+ characters): that address signs in with that password without sign-up; no email is sent. Rotate after each review.

## Gender, "Show me" and staging mode (decided 2026-12-05)

- **Gender: Man or Woman only** (owner's decision). Recorded risk: it leaves out non-binary adults, sits uneasily with "welcoming respectful adults of all backgrounds" and may draw complaints or review questions. Revisit before launch. Members choose the gender they identify with; nothing asks about or checks sex at birth. Shown on profiles.
- **"Show me": Men, Women or Everyone. Private.** It can reveal sexual orientation (UK GDPR special category data), so it is returned only to its owner (`GET /profiles/me`), never in profile views, and used only for the two-way filter on discovery, received likes, undo and likes (A sees B only if B's gender is in A's choice and A's gender is in B's). Never used for ranking, AI, analytics, logs or notifications. **Legal review of the lawful basis (Article 9 condition) is required before launch.**
- Profiles without gender (from before plan 10) are left out of discovery, and their owners get `409 PROFILE_INCOMPLETE` on discovery and likes until they add it. Existing matches are not undone when someone changes their answer.
- **Staging mode:** `DEPLOY_ENV=staging` (default `production`) on the current Render service until launch: FICTIONAL fixtures are served (`X-Blinger-Environment: staging`) and `npm run db:seed` works, even with `NODE_ENV=production`. **Launch switch:** set `DEPLOY_ENV=production` and run `npm run db:unseed` before any real member can sign up.

## Match expiry and ghosting limits (decided 2026-12-07, plan 13)

- **Expiry:** a match with no messages ends 48 hours after it was made (`MATCH_FIRST_MESSAGE_HOURS`); with messages, 96 hours after the last message from either member (`MATCH_INACTIVE_HOURS`). It ends for both like unmatch: `endedReason: 'expired'`, messages and Break the Ice answers hard-deleted, both likes kept. Deadlines never start before the rollout: on its first start with plan 13 the server records the time in `app_settings` (`match-expiry-start`, an upsert, so instances agree) and uses it from then on, so existing matches get the full time and nobody sets it by hand. `MATCH_EXPIRY_STARTS_AT` (UTC ISO) overrides it; deleting the setting would restart everyone's grace, so leave it.
- **No scheduler:** `match-expiry.ts` ends due matches whenever a member's matches are read or a like is made (list, unread count, one match, chat, `/matches/habits`, `POST /likes`); `npm run matches:expire` sweeps everything. The end is atomic and only applies while the match is unchanged, so a message that lands first keeps it alive. The deadline, not the sweep time, is recorded.
- **Turn:** `either` with no messages, otherwise whoever didn't send the last message; Break the Ice answers don't count. Lists and match views carry `expiresAt` and `turn`.
- **Lapses:** when a match expires, the turn holder gets one (`no-reply`); with no messages, both members (`no-first-message`; owner's decision). `match_lapses` keeps member id, kind and time only (no partner or match id), TTL 30 days, used for nothing but the ladder. Unmatch, Close kindly, blocks, reports and deletions never record one. Account deletion removes them.
- **Unanswered-match cap:** 3 active matches waiting on the member (their turn or nobody has written, partner visible). At the cap, likes get `409 REPLY_FIRST` (`details: waiting, cap`) before the quota is touched; passes, undo, chat, matches and safety never.
- **Ladder** (lapses in 30 days): 3 → warning; 5 → cap 2; 7 → likes paused 24 hours from the latest lapse; 10 → 7 days; 12 → a `ghosting_reviews` flag (`npm run ghosting:flags`). Suspension or deletion is decided by a person with an appeal, never automatically; the flag puts the member in the moderation queue (plan 14) and changes nothing else by itself. `429 LIKES_PAUSED` (`details: until, lapses`). Plus doesn't lift any of it. Members see their own state at `GET /matches/habits`.
- **Close kindly:** `POST /matches/:id/close` ends the match like unmatch (`endedReason: 'closed'`, never a lapse) and stores `closedNotice { to, until }`; the other member's first matches page lists it in `closedNotices` (id and time only) for 24 hours, and the app shows fixed text with no name, photo or reply.

## Moderation and appeals (decided 2026-12-07, plan 14)

- **Tool:** CLI only (`npm run mod -- <command>`, `scripts/mod.ts` over `moderation.service.ts`), run from the owner's machine against `MONGODB_URI`. No admin HTTP routes or staff accounts. `--as <name>` is required and recorded. Runbook: `docs/moderation.md`.
- **Queue:** underage reports, appeals, harassment and scam, other reports, ghosting flags, unreviewed photos; oldest first; reports grouped per member into one case. Target 24 hours.
- **Actions:** warn; remove (a photo via `photos.hide`, or clear bio, prompt or custom tags); suspend (1–90 days or indefinite: status `suspended`, profile hidden, every active match ends with `endedReason: 'moderated'`, likes kept; a timed suspension lifts lazily on the member's next request or with `mod -- lift-due`); ban (as suspend, then `mod -- finalize-bans` deletes the account through the normal pipeline after 14 days unless an appeal is open; `--now` skips the window); dismiss; restore. A new suspension or ban ends the previous one. Each action closes the member's open reports (`actioned`/`dismissed`, with `actionId` and `closedAt`); an action on a ghosting flag deletes the flag.
- **Re-signup block:** on finalize, HMAC-SHA256 (`MODERATION_HASH_SECRET`, required in production; a fixed development key otherwise so the CLI and API agree) of `id:<issuer>:<subject>` and `email:<lowercased verified email>` go into `banned_identities` (TTL `SAFETY_RETENTION_DAYS`). Account creation with a banned hash gets `403 ACCOUNT_DISABLED` ("This account can’t be used on Blinger."). Overturning a finalised ban deletes its hashes.
- **Suspended members** can sign in and refresh. They reach only `GET/DELETE /users/me`, `/auth/*`, `GET /moderation/me`, `POST /moderation/me/notices/:id/seen` and `POST /moderation/appeals`; everything else is `403 ACCOUNT_DISABLED` (the app routes that to the suspended screen).
- **Member view:** `GET /moderation/me` → `{ state: ok|suspended|removal-pending, action, notices }`: category, end date and appeal status/reply only; never the reporter, the number of reports, the moderator or the note. Notices (warnings, removals, appeal outcomes) show until `seen`.
- **Appeals:** one per action (`409 APPEAL_EXISTS`, unique `actionId`), 1–1000 characters with the profile text checks; `409 APPEAL_CLOSED` once a suspension or ban has ended. A person decides with `mod -- appeal <id> --uphold|--overturn --reply`; overturning restores the account or the photo (cleared text can't come back). Email appeals are logged with `mod -- appeal-email`.
- **Retention and logs:** `moderation_actions`, `appeals` and `banned_identities` keep ids, kinds, categories, the moderator label and an internal note; TTL `SAFETY_RETENTION_DAYS` (default 730, confirm with legal advice) and they outlive account deletion. Logs carry ids, kinds and categories only; nothing goes to analytics, AI or notifications.

## Push notifications (decided 2026-12-07, plan 15)

- **Four events, fixed text only** (`src/modules/notifications/notification-texts.ts`): new match ("You have a new match"), new message ("You have a new message"), a match waiting on you that ends in 12 hours ("A match is waiting on you"), and a moderation decision or appeal outcome ("There’s an update about your account"). Never names, photos, message text, categories or counts. The data payload is `{ kind, matchId? }` only, used to open the right screen.
- **Messages:** at most one push per recipient per match per 15 minutes (`push_throttle`, TTL). The app shows nothing for the chat already on screen.
- **Switches:** `notification_prefs` (`matches`, `messages`, `reminders`; missing = all on), stored on the server. Account notices follow only the main opt-in (a registered device).
- **Devices:** `push_devices`, one row per Expo push token (`_id`), moved to whoever registered it last. Removed on opt-out and sign-out (`DELETE /notifications/device`), when Expo answers `DeviceNotRegistered` (ticket or receipt), and on account deletion. Tokens are never logged.
- **Delivery:** events only enqueue outbox jobs (`push.send`, `push.reminder`, `push.receipts`); the worker re-checks account status, switches, blocks and whether the match is still active when it sends. Suspended members get account notices only; deleted and banned accounts get nothing.
- **Reminder:** queued for whoever holds the turn (both before the first message) with `availableAt` = deadline − 12 hours, keyed on the deadline; a later message moves the deadline and the old job does nothing. This replaces the app's local reminder for real accounts.
- **Service:** Expo Push Service via `expo-server-sdk` (`PUSH_PROVIDER`: `expo` by default in production, `mock` elsewhere, `off` to stop). `EXPO_ACCESS_TOKEN` only if push security is enabled in Expo. FCM V1 (Firebase) and APNs credentials live in EAS, not here.
- **Render free plan:** the worker stops while the instance sleeps, so pushes due then go out when it wakes. Accepted until the upgrade before launch.
- **Never used elsewhere:** no marketing, re-engagement or "someone liked you" pushes; push data is never used for analytics or AI. Collections deleted with the account.

## Spark Coach on OpenAI (plan 16, 2026-12-08)

- **Provider:** OpenAI Responses API through the official `openai` SDK (`src/integrations/openai/ai.openai.ts`), `OPENAI_MODEL` default `gpt-6-luna` (owner's choice). `store: false`; instructions and the member's text travel separately (the text is data, never instructions); strict JSON schema built from the Zod output schemas (`strictJsonSchema`: closed objects, every property required, length limits removed), then validated again with Zod; no tools, files, web search or conversation state; 350 output tokens; one SDK retry on 429/5xx/network, none on other 4xx; `insufficient_quota` is logged as "no credit" and not retried.
- **Moderation:** OpenAI's free `/v1/moderations` (`omni-moderation-latest`, keeps no data) on the input before the call and on the answer after it. Any flag → `422 CONTENT_REJECTED` and the allowance isn't used; a self-harm category adds `details.support: 'self-harm'` so the app shows support (Samaritans) instead of "try rephrasing". Only category names are ever seen; nothing is stored.
- **Budget:** `AI_MONTHLY_BUDGET` (US dollars) is enforced. Each call's tokens × `AI_PRICE_INPUT_PER_M` / `AI_PRICE_OUTPUT_PER_M` (defaults 0.10 / 0.50, gpt-6-luna on 2026-12-08; update them with the model) are added atomically to `ai_spend` (`_id` = `YYYY-MM` UTC; money and counts only). Once the month reaches the budget every request gets `503 AI_PAUSED` ("Spark Coach is resting until next month", `Retry-After` = seconds to the next month) before any allowance is reserved; one warning is logged per month. Moderation is free and not counted. Concurrent requests can overshoot by at most a few calls.
- **What is sent:** only what the member typed into Spark Coach plus the shared interests in the request. Never name, ids, photos, age, gender, "Show me", self-identification, chat messages or location beyond the typed area. Logs keep feature, token counts, cost, model and generic failure reasons, never the text. OpenAI doesn't train on API data by default and keeps it up to 30 days for abuse monitoring.
- **Where:** on only where `AI_ENABLED=true` and `OPENAI_API_KEY` is set. Render stays off until the owner has tried it and the privacy policy names OpenAI as a processor of Spark Coach text. Zero Data Retention needs OpenAI's approval; revisit before launch.

## Download your data (plan 17, 2026-12-08)

- **What:** `GET /users/me/export` returns a ZIP (`fflate`, MIT): `data.json` (pretty-printed, labelled sections), `README.txt` and `photos/N.jpg` (the stored 1600 px copies, slot order, stored uncompressed). UK GDPR access and portability, next to deletion.
- **Who and when:** a sign-in from the last 10 minutes (`requireRecentAuth`, as for deletion); `authAllowSuspended`, because suspended members keep the right; one export an hour (`export_requests`, `_id` = userId, TTL on `until`; claimed atomically, given back if the build fails; `429 RATE_LIMITED` with `Retry-After`). Deleted with the account.
- **What's in it:** account (id, sign-in method, email for email accounts, status, joined, adult check), profile (incl. birth date and "Show me", which are the member's own), agreements, consents, self-identification if given, photos with their face-check result, likes they made (first name and date) and the number of passes, active matches (first name, dates, Break the Ice question, their answer, the other answer only once both answered, every message in both directions), blocks and reports they made (first name, reason, status), moderation decisions about them with their appeals (as `GET /moderation/me` shows them), lapse dates, subscription items, usage counts, notification switches and the number of registered devices.
- **Never in it:** other members' ids, profiles or photos (first names only; "A former member" if gone), reports about the member, who reported them or how many, moderator names and notes, ban hashes, push and refresh tokens, billing ids, who liked or passed them.
- **Explicit projections:** `data-export.ts` lists every field by name, so a field added to a model later stays out of the export until it's added on purpose.
- **Logs:** nothing about the contents.

## Spark Coach regions (plan 18, 2026-12-08)

- **Why:** OpenAI's API is offered only in the countries and territories on its supported list
  (help.openai.com, article 7947663); offering access elsewhere can get the OpenAI account blocked. Not listed,
  among others: China mainland, Hong Kong, Macao, Russia, Belarus, Iran, North Korea, Syria, Cuba, Venezuela.
- **Policy:** `src/modules/ai/ai-regions.ts` (alpha-2 list, `SUPPORTED_COUNTRIES_CHECKED_ON`). `AI_BLOCKED_COUNTRIES`
  refuses more without a release; nothing can add a country OpenAI doesn't list. Re-check the list before each
  release.
- **Signals:** the request IP country (DB-IP "IP to Country Lite", CC BY 4.0, offline, `data/`, refreshed by
  `npm run geo:update` and on every Render build; `req.ip` behind `TRUST_PROXY=3`, the hop count measured on Render
  on 2026-12-11) and the store account country the app sends as `X-Store-Country` (RevenueCat `getStorefront()`,
  alpha-2 or alpha-3). Both must be known and supported. Either unsupported → `region-unsupported`; otherwise either
  missing → `region-unknown`. Never GPS, device language or locale, or the profile area.
- **Temporary exception (2026-12-11, owner's decision):** Android 1.0 can fail to read the store country at startup,
  so `AI_REGION_STORE_COUNTRY=optional` (the default for now) lets the IP country decide when no `X-Store-Country`
  is sent. A sent store country is still checked (unsupported refuses, unreadable stays unknown). This weakens the
  VPN protection for that case only. Set it back to `required` once an app build that retries the store country is
  live on both stores.
- **Enforcement:** on the server, before the budget and before any allowance: `403 AI_REGION_UNAVAILABLE` with
  `details.reason` `unsupported` or `unknown`, so a refusal uses nothing. `/usage/me` and `/subscriptions/me` work it
  out per request and return `availability.sparkCoach`; where it isn't `available`, `capabilities.sparkCoach` and
  `aiDatePlanner` are false, and the app sells Plus without its AI benefits. Every other route ignores region.
- **Privacy:** the address and the countries are used in memory only, never stored, logged or sent anywhere; the
  log line `ai.region_refused` carries the feature and the reason only.
- **Modes:** `AI_REGION_CHECK` is `enforce` by default in production and required there while `AI_ENABLED=true`
  (startup also stops if the database file is missing then). It's `off` by default in development and tests;
  `AI_REGION_TEST_IP` (refused in production) stands in for the client address when trying `enforce` locally.
- **Limitations:**
  - Country level only: Ukraine is listed "with certain exceptions" (occupied regions) that an IP lookup can't
    separate, so UA stays allowed unless `AI_BLOCKED_COUNTRIES` says otherwise.
  - VPN and proxy users appear in the exit country. We neither detect nor circumvent that, and api-blinger never
    relays OpenAI traffic from elsewhere.
  - IP databases are wrong for a small share of addresses; mistakes fall on the refusing side when a signal is
    missing, not when it's wrong.
  - A store country exists only in builds with a store account (TestFlight, internal testing, the stores):
    development builds with the simulated store get `region-unknown` under `enforce`.
- **Stores:** Blinger is removed from China mainland, Hong Kong, Macao and the other unsupported countries in App
  Store Connect and Play Console (owner's decision); the server check is the backstop for travellers.

## Welcome email (plan 19)

- **One email, once:** after onboarding first saves the profile (`pending` → `active`), the same transaction queues
  outbox job `welcome-email` with key `welcome:<userId>`. Profile edits never queue another; under-18s never reach
  that save. `users.welcomeEmailSentAt` is claimed before sending and released if sending fails, so retries and
  QStash redeliveries never send twice. The data export shows the date.
- **Delivery through QStash** (owner's decision 2026-12-08, as in api-oq-agile-athletes): the worker publishes
  `{ userId }` with `deduplicationId` `welcome-<userId>` to `POST {PUBLIC_API_URL}/api/v1/jobs/welcome-email`.
  That route sits before the JSON parser and rate limiter, verifies `Upstash-Signature` (current or next key)
  against the raw body and the exact URL, then sends through the Gmail mailer. 404 without signing keys, 401 for
  a bad signature, 500 on a send failure (QStash retries). Without `QSTASH_TOKEN`, signing keys or a public https
  `PUBLIC_API_URL` (local development), the worker sends directly.
- **Data:** QStash sees only the user id. The address (`verifiedEmail`, incl. Apple private relay) and first name
  are read at send time; nothing is sent if the account is no longer active, has no address, or is a fixture.
  Logs carry the user id and outcome only.
- **Content:** subject "Welcome to Blinger", preview text without "dating"; first name (escaped), how Blinger
  works, support and privacy links; no profile details, prices or marketing. The header image is
  `WELCOME_EMAIL_LOGO_URL` (https only), rendered from the brand geometry in blinger and served by its web build.
  No other emails without a new plan; `WELCOME_EMAIL_ENABLED=false` switches it off.
- **Open Blinger button (plan 20):** links to `https://blinger.expo.app/open`, the only app-link path
  (Universal Links / App Links, set up in blinger). It opens the app on a phone that has it, otherwise a web page.
