import { Router, type RequestHandler } from 'express';
import { z } from 'zod';
import { sendData } from '../../lib/http.js';
import { createRateLimiter } from '../../middleware/rate-limit.js';
import { validate } from '../../middleware/validate.js';
import { getActor } from '../auth/authenticate.js';
import { IDENTITY_OPTIONS } from './consent.model.js';
import type { ConsentService } from './consent.service.js';

export const SelfIdentificationBody = z.strictObject({
  identities: z.array(z.enum(IDENTITY_OPTIONS)).min(1).max(IDENTITY_OPTIONS.length),
  consentVersion: z.string().min(1).max(20),
});

type Validated<T> = { body: T };

/** Consent records and optional self-identification. Every response is private and never cached. */
export function consentRouter(deps: { consent: ConsentService; auth: RequestHandler }): Router {
  const router = Router();
  const noStore: RequestHandler = (_req, res, next) => {
    res.setHeader('Cache-Control', 'no-store');
    next();
  };
  const writeLimiter = createRateLimiter({
    windowMs: 60_000,
    max: 20,
    keyGenerator: (_req, res) => `consent:${getActor(res).user.id}`,
  });

  router.get('/me/consents', deps.auth, noStore, async (_req, res) => {
    sendData(res, { items: await deps.consent.list(getActor(res).user) });
  });

  router.get('/me/self-identification', deps.auth, noStore, async (_req, res) => {
    sendData(res, await deps.consent.getSelfIdentification(getActor(res).user));
  });

  router.put(
    '/me/self-identification',
    deps.auth,
    noStore,
    writeLimiter,
    validate({ body: SelfIdentificationBody }),
    async (_req, res) => {
      const { body } = res.locals.validated as Validated<z.infer<typeof SelfIdentificationBody>>;
      sendData(res, await deps.consent.saveSelfIdentification(getActor(res).user, body));
    },
  );

  router.delete('/me/self-identification', deps.auth, noStore, writeLimiter, async (_req, res) => {
    await deps.consent.withdrawSelfIdentification(getActor(res).user);
    res.status(204).end();
  });

  return router;
}
