import express, { Router, type RequestHandler } from 'express';
import { z } from 'zod';
import type { AgeCheckProvider } from '../../integrations/didit/age-check.provider.js';
import type { Clock } from '../../lib/clock.js';
import { AppError, ErrorCode } from '../../lib/errors.js';
import { sendData } from '../../lib/http.js';
import { createRateLimiter } from '../../middleware/rate-limit.js';
import { validate } from '../../middleware/validate.js';
import { getActor } from '../auth/authenticate.js';
import { isCleared, STORE_AGE_SIGNALS } from './age-assurance.rules.js';
import type { AgeAssuranceService } from './age-assurance.service.js';

export const StoreSignalBody = z.strictObject({ storeAgeSignal: z.enum(STORE_AGE_SIGNALS) });

/**
 * Plan 22 guard for discovery, likes, undo, received likes, matches and chat. Never on safety, account,
 * export, notification settings, legal or support routes. Runs after `requireActive`.
 */
export function requireAgeCleared(ageAssurance: AgeAssuranceService): RequestHandler {
  return async (_req, res, next) => {
    const { user } = getActor(res);
    const status = await ageAssurance.statusFor(user.id, user.ageAssurance.status);
    if (isCleared(status)) {
      next();
      return;
    }
    if (status === 'underage')
      throw new AppError(403, ErrorCode.UNDERAGE, 'Blinger is for adults aged 18 and over.');
    throw new AppError(
      403,
      ErrorCode.AGE_ASSURANCE_REQUIRED,
      'Please confirm you’re 18 or over to carry on.',
      {
        details: { status },
      },
    );
  };
}

export function ageAssuranceRouter(deps: {
  ageAssurance: AgeAssuranceService;
  auth: RequestHandler;
}): Router {
  const router = Router();
  const limiter = createRateLimiter({
    windowMs: 60_000,
    max: 30,
    keyGenerator: (_req, res) => `age:${getActor(res).user.id}`,
  });
  const noStore: RequestHandler = (_req, res, next) => {
    res.setHeader('Cache-Control', 'no-store');
    next();
  };

  router.get('/age-assurance/me', deps.auth, limiter, noStore, async (_req, res) => {
    sendData(res, await deps.ageAssurance.view(getActor(res).user.id));
  });

  router.post('/age-assurance/session', deps.auth, limiter, noStore, async (_req, res) => {
    sendData(res, await deps.ageAssurance.startSession(getActor(res).user.id));
  });

  router.post(
    '/age-assurance/signal',
    deps.auth,
    limiter,
    noStore,
    validate({ body: StoreSignalBody }),
    async (_req, res) => {
      const { body } = res.locals.validated as { body: z.infer<typeof StoreSignalBody> };
      sendData(res, await deps.ageAssurance.storeSignal(getActor(res).user.id, body.storeAgeSignal));
    },
  );

  return router;
}

/**
 * POST /api/v1/age-assurance/webhook: called only by the provider. Mounted before the JSON parser because
 * the signature covers the raw body. 401 for a bad or stale signature; the decision is re-read from the
 * provider, never taken from the body; a failure becomes 500 so the provider retries.
 */
export function ageAssuranceWebhookRouter(deps: {
  ageAssurance: AgeAssuranceService;
  provider: AgeCheckProvider;
  clock: Clock;
}): Router {
  const router = Router();
  router.post('/', express.raw({ type: '*/*', limit: '512kb' }), async (req, res) => {
    const raw = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
    const notice = deps.provider.verifyWebhook(raw, (name) => req.get(name), deps.clock.now());
    if (!notice) throw new AppError(401, ErrorCode.UNAUTHENTICATED, 'Invalid signature.');
    await deps.ageAssurance.onWebhook(notice.sessionId);
    res.status(200).json({ data: { received: true } });
  });
  return router;
}
