import { Router, type RequestHandler } from 'express';
import { z } from 'zod';
import { sendData } from '../../lib/http.js';
import { createRateLimiter } from '../../middleware/rate-limit.js';
import { validate } from '../../middleware/validate.js';
import { getActor } from '../auth/authenticate.js';
import { PUSH_PLATFORMS } from './notification.model.js';
import type { NotificationsService } from './notifications.service.js';

/** An Expo push token: ExponentPushToken[…] or ExpoPushToken[…]. */
export const PushToken = z
  .string()
  .max(200)
  .regex(/^Expo(nent)?PushToken\[[A-Za-z0-9_-]+\]$/, 'Not an Expo push token.');

export const DeviceBody = z.strictObject({ token: PushToken, platform: z.enum(PUSH_PLATFORMS) });
export const RemoveDeviceBody = z.strictObject({ token: PushToken });
export const PreferencesBody = z
  .strictObject({ matches: z.boolean(), messages: z.boolean(), reminders: z.boolean() })
  .partial()
  .refine((v) => Object.keys(v).length > 0, 'Send at least one switch.');

type Validated<T> = { body: T };

/** Plan 15. Suspended members may use these (they still get account notices). */
export function notificationsRouter(deps: {
  notifications: NotificationsService;
  auth: RequestHandler;
}): Router {
  const router = Router();
  const noStore: RequestHandler = (_req, res, next) => {
    res.setHeader('Cache-Control', 'no-store');
    next();
  };
  const limiter = createRateLimiter({
    windowMs: 60_000,
    max: 30,
    keyGenerator: (_req, res) => `notifications:${getActor(res).user.id}`,
  });

  router.put(
    '/notifications/device',
    deps.auth,
    noStore,
    limiter,
    validate({ body: DeviceBody }),
    async (_req, res) => {
      const { body } = res.locals.validated as Validated<z.infer<typeof DeviceBody>>;
      await deps.notifications.registerDevice(getActor(res).user, body);
      res.status(204).end();
    },
  );

  router.delete(
    '/notifications/device',
    deps.auth,
    noStore,
    limiter,
    validate({ body: RemoveDeviceBody }),
    async (_req, res) => {
      const { body } = res.locals.validated as Validated<z.infer<typeof RemoveDeviceBody>>;
      await deps.notifications.removeDevice(getActor(res).user, body.token);
      res.status(204).end();
    },
  );

  router.get('/notifications/preferences', deps.auth, noStore, async (_req, res) => {
    sendData(res, await deps.notifications.preferences(getActor(res).user));
  });

  router.put(
    '/notifications/preferences',
    deps.auth,
    noStore,
    limiter,
    validate({ body: PreferencesBody }),
    async (_req, res) => {
      const { body } = res.locals.validated as Validated<z.infer<typeof PreferencesBody>>;
      sendData(res, await deps.notifications.updatePreferences(getActor(res).user, body));
    },
  );

  return router;
}
