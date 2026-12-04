import { Router, type RequestHandler } from 'express';
import { z } from 'zod';
import { sendData } from '../../lib/http.js';
import { requireIdempotencyKey } from '../../middleware/idempotency.js';
import { validate } from '../../middleware/validate.js';
import { getActor, requireActive } from '../auth/authenticate.js';
import { ICEBREAKER_ANSWER_MAX } from './icebreaker-prompts.js';
import type { MatchesService } from './matches.service.js';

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

type Validated<T> = { body: T; query: T; params: T };

export function matchesRouter(deps: { matches: MatchesService; auth: RequestHandler }): Router {
  const router = Router();
  const noStore: RequestHandler = (_req, res, next) => {
    res.setHeader('Cache-Control', 'no-store');
    next();
  };

  router.get(
    '/matches',
    deps.auth,
    requireActive,
    noStore,
    validate({ query: MatchesQuery }),
    async (_req, res) => {
      const { query } = res.locals.validated as Validated<z.infer<typeof MatchesQuery>>;
      sendData(res, await deps.matches.list(getActor(res).user, query));
    },
  );

  router.get(
    '/matches/:matchId',
    deps.auth,
    requireActive,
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

  return router;
}
