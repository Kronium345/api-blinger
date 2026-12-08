import { Router, type RequestHandler } from 'express';
import { sendData } from '../../lib/http.js';
import { getActor } from '../auth/authenticate.js';
import type { RegionCheck } from '../ai/ai-region-check.js';
import { withRegion } from './plans.js';
import type { UsageService } from './usage.service.js';

export function usageRouter(deps: {
  usage: UsageService;
  regionCheck: RegionCheck;
  auth: RequestHandler;
}): Router {
  const router = Router();
  router.get('/usage/me', deps.auth, async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    sendData(res, withRegion(await deps.usage.snapshot(getActor(res).user), deps.regionCheck(req)));
  });
  return router;
}
