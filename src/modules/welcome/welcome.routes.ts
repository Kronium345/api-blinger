import express, { Router } from 'express';
import { z } from 'zod';
import { AppError, ErrorCode } from '../../lib/errors.js';
import type { WelcomeService } from './welcome.service.js';

const bodySchema = z.object({ userId: z.string().min(1).max(64) });

/**
 * POST /api/v1/jobs/welcome-email: called only by QStash. Mounted before the JSON parser because the
 * signature covers the raw body. 404 when signing keys aren't set; 401 for a bad signature; 200 once sent
 * or skipped; a send failure becomes 500 so QStash retries (the sent claim makes retries safe).
 */
export function welcomeJobsRouter(deps: { welcome: WelcomeService }): Router {
  const router = Router();
  router.post('/welcome-email', express.text({ type: '*/*', limit: '2kb' }), async (req, res) => {
    if (!deps.welcome.acceptsCalls) throw new AppError(404, ErrorCode.NOT_FOUND, 'Not found.');
    const raw = typeof req.body === 'string' ? req.body : '';
    if (!(await deps.welcome.verify(req.get('upstash-signature'), raw))) {
      throw new AppError(401, ErrorCode.UNAUTHENTICATED, 'Invalid signature.');
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      parsed = null;
    }
    const body = bodySchema.safeParse(parsed);
    if (!body.success) throw new AppError(400, ErrorCode.VALIDATION_ERROR, 'Invalid job.');
    const outcome = await deps.welcome.deliver(body.data.userId);
    res.status(200).json({ data: { outcome } });
  });
  return router;
}
