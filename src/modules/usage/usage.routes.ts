import { Router, type RequestHandler } from 'express';
import { sendData } from '../../lib/http.js';
import { getActor } from '../auth/authenticate.js';
import type { UsageService } from './usage.service.js';

export function usageRouter(deps: { usage: UsageService; auth: RequestHandler }): Router {
  const router = Router();
  router.get('/usage/me', deps.auth, async (_req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    sendData(res, await deps.usage.snapshot(getActor(res).user));
  });
  return router;
}
