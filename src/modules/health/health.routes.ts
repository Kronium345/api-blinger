import { Router } from 'express';
import { AppError } from '../../lib/errors.js';
import { sendData } from '../../lib/http.js';
import type { HealthService } from './health.service.js';

export function healthRouter(service: HealthService): Router {
  const router = Router();

  router.get('/live', (_req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    sendData(res, { status: 'ok' });
  });

  router.get('/ready', async (_req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    const report = await service.readiness();
    if (!report.ready) {
      throw new AppError(503, 'SERVICE_UNAVAILABLE', 'The service is not ready.', {
        details: { checks: report.checks },
        retryAfter: 5,
      });
    }
    sendData(res, { status: 'ready', checks: report.checks });
  });

  return router;
}
