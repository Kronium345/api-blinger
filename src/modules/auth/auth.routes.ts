import { Router } from 'express';
import { z } from 'zod';
import { sendData } from '../../lib/http.js';
import { createRateLimiter } from '../../middleware/rate-limit.js';
import { validate } from '../../middleware/validate.js';
import type { AuthService, IssuedSession } from './auth.service.js';

export const SignInParams = z.strictObject({ provider: z.enum(['apple', 'google']) });
export const SignInBody = z.strictObject({ idToken: z.string().min(10).max(8192) });
export const RefreshBody = z.strictObject({ refreshToken: z.string().min(20).max(256) });

export function toSessionView(session: IssuedSession) {
  return {
    accessToken: session.accessToken,
    accessTokenExpiresAt: session.accessTokenExpiresAt.toISOString(),
    refreshToken: session.refreshToken,
    refreshTokenExpiresAt: session.refreshTokenExpiresAt.toISOString(),
    tokenType: 'Bearer' as const,
    /** The member's own opaque ID (the same as GET /users/me `id`). */
    userId: session.userId,
  };
}

/** Sign-in and session routes. Unauthenticated, so they have their own stricter per-IP limit. */
export function authRouter(deps: {
  auth: AuthService;
  rateLimit?: { windowMs: number; max: number };
}): Router {
  const router = Router();
  const limiter = createRateLimiter(deps.rateLimit ?? { windowMs: 60_000, max: 20 });
  // Tokens must never be cached by proxies or the client's HTTP cache.
  router.use('/auth', (_req, res, next) => {
    res.setHeader('Cache-Control', 'no-store');
    next();
  });

  router.post('/auth/refresh', limiter, validate({ body: RefreshBody }), async (_req, res) => {
    const { refreshToken } = (res.locals.validated as { body: z.infer<typeof RefreshBody> }).body;
    sendData(res, toSessionView(await deps.auth.refresh(refreshToken)));
  });

  router.post('/auth/logout', limiter, validate({ body: RefreshBody }), async (_req, res) => {
    const { refreshToken } = (res.locals.validated as { body: z.infer<typeof RefreshBody> }).body;
    await deps.auth.logout(refreshToken);
    res.status(204).end();
  });

  router.post(
    '/auth/:provider',
    limiter,
    validate({ params: SignInParams, body: SignInBody }),
    async (_req, res) => {
      const { params, body } = res.locals.validated as {
        params: z.infer<typeof SignInParams>;
        body: z.infer<typeof SignInBody>;
      };
      sendData(res, toSessionView(await deps.auth.signIn(params.provider, body.idToken)));
    },
  );

  return router;
}
