import { Router, type RequestHandler } from 'express';
import { AppError, ErrorCode } from '../../lib/errors.js';
import { sendData } from '../../lib/http.js';
import { createRateLimiter } from '../../middleware/rate-limit.js';
import { getActor } from '../auth/authenticate.js';
import type { RegionCheck } from '../ai/ai-region-check.js';
import { withRegion } from '../usage/plans.js';
import type { SubscriptionsService } from './subscriptions.service.js';

export function subscriptionsRouter(deps: {
  subscriptions: SubscriptionsService;
  regionCheck: RegionCheck;
  auth: RequestHandler;
}): Router {
  const router = Router();
  // Per-user limit: the app calls sync after a purchase or restore, not in a loop.
  const syncLimiter = createRateLimiter({
    windowMs: 60_000,
    max: 6,
    keyGenerator: (_req, res) => `sync:${getActor(res).user.id}`,
  });

  router.get('/subscriptions/me', deps.auth, async (req, res) => {
    const entitlement = await deps.subscriptions.getEntitlement(getActor(res).user);
    if (entitlement.state === 'unknown') {
      // Indeterminate premium state: a 503, not a misleading paywall.
      throw new AppError(
        503,
        ErrorCode.PREMIUM_STATE_UNAVAILABLE,
        'We could not confirm your subscription right now.',
        {
          retryAfter: 30,
        },
      );
    }
    res.setHeader('Cache-Control', 'no-store');
    sendData(res, withRegion(deps.subscriptions.toView(entitlement), deps.regionCheck(req)));
  });

  // Idempotent: it only re-reads RevenueCat. The client never supplies purchase state or IDs.
  router.post('/subscriptions/sync', deps.auth, syncLimiter, async (req, res) => {
    const entitlement = await deps.subscriptions.sync(getActor(res).user);
    res.setHeader('Cache-Control', 'no-store');
    sendData(res, withRegion(deps.subscriptions.toView(entitlement), deps.regionCheck(req)));
  });

  return router;
}
