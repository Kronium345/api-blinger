import { Router, type RequestHandler } from 'express';
import { z } from 'zod';
import { sendData } from '../../lib/http.js';
import { validate } from '../../middleware/validate.js';
import { getActor } from '../auth/authenticate.js';
import { REPORT_REASONS } from './safety.model.js';
import type { SafetyService } from './safety.service.js';

const id = z
  .string()
  .min(1)
  .max(64)
  .regex(/^[A-Za-z0-9_-]+$/);
export const BlockBody = z.strictObject({ targetId: id });
export const BlockParams = z.strictObject({ targetId: id });
export const ReportBody = z.strictObject({
  targetId: id,
  reason: z.enum(REPORT_REASONS),
  details: z.string().trim().max(1000).optional(),
  /** A chat message from the reported member, kept with the report with up to 10 messages before it. */
  messageId: z
    .string()
    .regex(/^[a-f0-9]{24}$/)
    .optional(),
});

type Validated<T> = { body: T; params: T };

export function safetyRouter(deps: { safety: SafetyService; auth: RequestHandler }): Router {
  const router = Router();

  router.get('/blocks', deps.auth, async (_req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    sendData(res, { items: await deps.safety.list(getActor(res).user) });
  });

  router.post('/blocks', deps.auth, validate({ body: BlockBody }), async (_req, res) => {
    const { body } = res.locals.validated as Validated<z.infer<typeof BlockBody>>;
    sendData(res, await deps.safety.block(getActor(res).user, body.targetId), { status: 201 });
  });

  router.delete('/blocks/:targetId', deps.auth, validate({ params: BlockParams }), async (_req, res) => {
    const { params } = res.locals.validated as Validated<z.infer<typeof BlockParams>>;
    await deps.safety.unblock(getActor(res).user, params.targetId);
    res.status(204).end();
  });

  router.post('/reports', deps.auth, validate({ body: ReportBody }), async (_req, res) => {
    const { body } = res.locals.validated as Validated<z.infer<typeof ReportBody>>;
    sendData(res, await deps.safety.report(getActor(res).user, body), { status: 201 });
  });

  return router;
}
