import { Router } from 'express';
import { AppError, ErrorCode } from '../../lib/errors.js';
import { webhookBodySchema, type RevenueCatWebhookService } from './revenuecat-webhook.service.js';

/**
 * POST /webhooks/revenuecat. Separate authentication (shared Authorization value, constant-time check),
 * no end-user token. Responds 200 only after the event and its job are durably stored; no external
 * calls on this path. RevenueCat retries any non-200.
 */
export function webhooksRouter(deps: { webhook: RevenueCatWebhookService }): Router {
  const router = Router();
  router.post('/webhooks/revenuecat', async (req, res) => {
    deps.webhook.authenticate(req.get('authorization'));
    if (!req.is('application/json')) {
      throw new AppError(415, ErrorCode.UNSUPPORTED_MEDIA_TYPE, 'Content-Type must be application/json.');
    }
    const body = webhookBodySchema.parse(req.body);
    const { outcome } = await deps.webhook.receive(body);
    res.status(200).json({ data: { received: true, outcome } });
  });
  return router;
}
