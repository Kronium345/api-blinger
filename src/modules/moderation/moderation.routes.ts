import { Router, type RequestHandler } from 'express';
import { z } from 'zod';
import { sendData } from '../../lib/http.js';
import { validate } from '../../middleware/validate.js';
import { getActor } from '../auth/authenticate.js';
import type { ModerationService } from './moderation.service.js';

const uuid = z.uuid();
export const NoticeParams = z.strictObject({ id: uuid });
export const AppealBody = z.strictObject({ actionId: uuid, text: z.string().trim().min(1).max(1000) });

type Validated<T> = { body: T; params: T };

/**
 * The member's side of moderation (plan 14). Mounted with the auth that lets suspended members in:
 * these and `/users/me` are all a suspended member can reach. Moderators use the CLI, never HTTP.
 */
export function moderationRouter(deps: { moderation: ModerationService; auth: RequestHandler }): Router {
  const router = Router();

  router.get('/moderation/me', deps.auth, async (_req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    sendData(res, await deps.moderation.me(getActor(res).user));
  });

  router.post(
    '/moderation/me/notices/:id/seen',
    deps.auth,
    validate({ params: NoticeParams }),
    async (_req, res) => {
      const { params } = res.locals.validated as Validated<z.infer<typeof NoticeParams>>;
      await deps.moderation.seen(getActor(res).user, params.id);
      res.status(204).end();
    },
  );

  router.post('/moderation/appeals', deps.auth, validate({ body: AppealBody }), async (_req, res) => {
    const { body } = res.locals.validated as Validated<z.infer<typeof AppealBody>>;
    sendData(res, await deps.moderation.appeal(getActor(res).user, body), { status: 201 });
  });

  return router;
}
