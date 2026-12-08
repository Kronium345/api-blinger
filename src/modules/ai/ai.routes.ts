import { Router, type RequestHandler } from 'express';
import { sendData } from '../../lib/http.js';
import { requireIdempotencyKey } from '../../middleware/idempotency.js';
import { createRateLimiter } from '../../middleware/rate-limit.js';
import { getActor } from '../auth/authenticate.js';
import type { RegionCheck } from './ai-region-check.js';
import type { AiService, SparkCoachFeature } from './ai.service.js';

const FEATURES: SparkCoachFeature[] = ['profile-coach', 'conversation-coach', 'date-planner'];

export function aiRouter(deps: { ai: AiService; regionCheck: RegionCheck; auth: RequestHandler }): Router {
  const router = Router();
  // Burst protection on top of the monthly/daily allowance.
  const limiter = createRateLimiter({
    windowMs: 60_000,
    max: 10,
    keyGenerator: (_req, res) => `ai:${getActor(res).user.id}`,
  });

  for (const feature of FEATURES) {
    router.post(`/ai/${feature}`, deps.auth, limiter, async (req, res) => {
      const key = requireIdempotencyKey(req);
      const { output, replayed } = await deps.ai.run(
        feature,
        getActor(res).user,
        req.body,
        key,
        deps.regionCheck(req),
      );
      if (replayed) res.setHeader('Idempotent-Replayed', 'true');
      sendData(res, output);
    });
  }
  return router;
}
