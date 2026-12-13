import { Router, type RequestHandler } from 'express';
import { z } from 'zod';
import { sendData } from '../../lib/http.js';
import { requireIdempotencyKey } from '../../middleware/idempotency.js';
import { validate } from '../../middleware/validate.js';
import { getActor, requireActive } from '../auth/authenticate.js';
import type { MatchingService } from './matching.service.js';

const id = z
  .string()
  .min(1)
  .max(64)
  .regex(/^[A-Za-z0-9_-]+$/);
export const DiscoveryQuery = z.strictObject({
  cursor: id.optional(),
  limit: z.coerce.number().int().min(1).max(50).optional(),
});
export const DecisionBody = z.strictObject({ targetId: id, action: z.enum(['like', 'pass']) });

type Validated<T> = { body: T; query: T; params: T };

export function matchingRouter(deps: {
  matching: MatchingService;
  auth: RequestHandler;
  ageCleared?: RequestHandler;
}): Router {
  const cleared: RequestHandler =
    deps.ageCleared ??
    ((_req, _res, next) => {
      next();
    });
  const router = Router();
  const noStore: RequestHandler = (_req, res, next) => {
    res.setHeader('Cache-Control', 'no-store');
    next();
  };

  router.get(
    '/discovery',
    deps.auth,
    requireActive,
    cleared,
    noStore,
    validate({ query: DiscoveryQuery }),
    async (_req, res) => {
      const { query } = res.locals.validated as Validated<z.infer<typeof DiscoveryQuery>>;
      sendData(res, await deps.matching.discover(getActor(res).user, query));
    },
  );

  router.post(
    '/likes',
    deps.auth,
    requireActive,
    cleared,
    validate({ body: DecisionBody }),
    async (req, res) => {
      const idempotencyKey = requireIdempotencyKey(req);
      const { body } = res.locals.validated as Validated<z.infer<typeof DecisionBody>>;
      sendData(res, await deps.matching.decide(getActor(res).user, { ...body, idempotencyKey }));
    },
  );

  router.get('/likes/received', deps.auth, requireActive, cleared, noStore, async (_req, res) => {
    sendData(res, await deps.matching.received(getActor(res).user));
  });

  router.post('/likes/undo', deps.auth, requireActive, cleared, async (req, res) => {
    const idempotencyKey = requireIdempotencyKey(req);
    sendData(res, await deps.matching.undo(getActor(res).user, { idempotencyKey }));
  });

  return router;
}
