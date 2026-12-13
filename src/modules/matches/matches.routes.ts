import { Router, type Request, type RequestHandler } from 'express';
import { z } from 'zod';
import { sendData } from '../../lib/http.js';
import { requireIdempotencyKey } from '../../middleware/idempotency.js';
import { createRateLimiter } from '../../middleware/rate-limit.js';
import { validate } from '../../middleware/validate.js';
import { getActor, requireActive } from '../auth/authenticate.js';
import { ICEBREAKER_ANSWER_MAX } from './icebreaker-prompts.js';
import type { MatchesService } from './matches.service.js';
import { MESSAGE_MAX } from './message.model.js';

const id = z
  .string()
  .min(1)
  .max(64)
  .regex(/^[A-Za-z0-9_-]+$/);
export const MatchesQuery = z.strictObject({
  cursor: z
    .string()
    .min(3)
    .max(100)
    .regex(/^[0-9]+-[A-Za-z0-9_-]+$/)
    .optional(),
});
export const MatchParams = z.strictObject({ matchId: id });
// Length is re-checked after trimming in the service.
export const IcebreakerBody = z.strictObject({
  answer: z
    .string()
    .min(1)
    .max(ICEBREAKER_ANSWER_MAX + 50),
});

const messageCursor = z
  .string()
  .min(26)
  .max(60)
  .regex(/^[0-9]+-[a-f0-9]{24}$/);
export const MessagesQuery = z.strictObject({
  before: messageCursor.optional(),
  after: messageCursor.optional(),
});
export const MessageBody = z.strictObject({
  // Length is re-checked after trimming in the service.
  body: z
    .string()
    .min(1)
    .max(MESSAGE_MAX + 100),
  clientId: z
    .string()
    .min(8)
    .max(64)
    .regex(/^[A-Za-z0-9_-]+$/),
});

/** Chat polling (reading messages, the list and the unread count): limited per member, not per IP. */
const POLL_PATH = /^\/matches(\/unread-count|\/[A-Za-z0-9_-]+\/messages)?\/?$/;
export const isPollRequest = (req: Request) => req.method === 'GET' && POLL_PATH.test(req.path);

/** Per-member limits: 4-second polling with headroom, and 20 messages a minute. */
export const CHAT_LIMITS = { pollPerMinute: 90, sendPerMinute: 20 };

type Validated<T> = { body: T; query: T; params: T };

export function matchesRouter(deps: {
  matches: MatchesService;
  auth: RequestHandler;
  limits?: typeof CHAT_LIMITS;
  /** Plan 22: discovery, matches and chat wait for an age check when one is required. */
  ageCleared?: RequestHandler;
}): Router {
  const cleared: RequestHandler =
    deps.ageCleared ??
    ((_req, _res, next) => {
      next();
    });
  const router = Router();
  const limits = deps.limits ?? CHAT_LIMITS;
  const byMember = (_req: Request, res: Parameters<RequestHandler>[1]) => getActor(res).user.id;
  const pollLimit = createRateLimiter({
    windowMs: 60_000,
    max: limits.pollPerMinute,
    keyGenerator: byMember,
  });
  const sendLimit = createRateLimiter({
    windowMs: 60_000,
    max: limits.sendPerMinute,
    keyGenerator: byMember,
  });
  const noStore: RequestHandler = (_req, res, next) => {
    res.setHeader('Cache-Control', 'no-store');
    next();
  };

  router.get(
    '/matches',
    deps.auth,
    pollLimit,
    requireActive,
    cleared,
    noStore,
    validate({ query: MatchesQuery }),
    async (_req, res) => {
      const { query } = res.locals.validated as Validated<z.infer<typeof MatchesQuery>>;
      sendData(res, await deps.matches.list(getActor(res).user, query));
    },
  );

  // Before /matches/:matchId, which would otherwise take "unread-count" as an id.
  router.get(
    '/matches/unread-count',
    deps.auth,
    pollLimit,
    requireActive,
    cleared,
    noStore,
    async (_req, res) => {
      sendData(res, await deps.matches.unreadCount(getActor(res).user));
    },
  );

  // Plan 13: the caller's own cap, lapses and ladder level. Before /matches/:matchId too.
  router.get('/matches/habits', deps.auth, requireActive, noStore, async (_req, res) => {
    sendData(res, await deps.matches.habits(getActor(res).user));
  });

  router.get(
    '/matches/:matchId/messages',
    deps.auth,
    pollLimit,
    requireActive,
    cleared,
    noStore,
    validate({ params: MatchParams, query: MessagesQuery }),
    async (_req, res) => {
      const { params, query } = res.locals.validated as Validated<
        z.infer<typeof MatchParams> & z.infer<typeof MessagesQuery>
      >;
      sendData(res, await deps.matches.messages(getActor(res).user, params.matchId, query));
    },
  );

  router.post(
    '/matches/:matchId/messages',
    deps.auth,
    sendLimit,
    requireActive,
    cleared,
    validate({ params: MatchParams, body: MessageBody }),
    async (_req, res) => {
      const { params, body } = res.locals.validated as Validated<
        z.infer<typeof MatchParams> & z.infer<typeof MessageBody>
      >;
      sendData(res, await deps.matches.send(getActor(res).user, params.matchId, body), { status: 201 });
    },
  );

  router.get(
    '/matches/:matchId',
    deps.auth,
    requireActive,
    cleared,
    noStore,
    validate({ params: MatchParams }),
    async (_req, res) => {
      const { params } = res.locals.validated as Validated<z.infer<typeof MatchParams>>;
      sendData(res, await deps.matches.get(getActor(res).user, params.matchId));
    },
  );

  router.put(
    '/matches/:matchId/icebreaker',
    deps.auth,
    requireActive,
    cleared,
    noStore,
    validate({ params: MatchParams, body: IcebreakerBody }),
    async (req, res) => {
      requireIdempotencyKey(req);
      const { params, body } = res.locals.validated as Validated<
        z.infer<typeof MatchParams> & z.infer<typeof IcebreakerBody>
      >;
      sendData(res, await deps.matches.answer(getActor(res).user, params.matchId, body.answer));
    },
  );

  router.post(
    '/matches/:matchId/unmatch',
    deps.auth,
    requireActive,
    validate({ params: MatchParams }),
    async (req, res) => {
      requireIdempotencyKey(req);
      const { params } = res.locals.validated as Validated<z.infer<typeof MatchParams>>;
      await deps.matches.unmatch(getActor(res).user, params.matchId);
      res.status(204).end();
    },
  );

  router.post(
    '/matches/:matchId/close',
    deps.auth,
    requireActive,
    validate({ params: MatchParams }),
    async (req, res) => {
      requireIdempotencyKey(req);
      const { params } = res.locals.validated as Validated<z.infer<typeof MatchParams>>;
      await deps.matches.close(getActor(res).user, params.matchId);
      res.status(204).end();
    },
  );

  return router;
}
