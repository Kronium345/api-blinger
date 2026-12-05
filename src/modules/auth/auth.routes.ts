import { Router } from 'express';
import { z } from 'zod';
import { sendData } from '../../lib/http.js';
import { createRateLimiter } from '../../middleware/rate-limit.js';
import { validate } from '../../middleware/validate.js';
import type { AuthService, IssuedSession } from './auth.service.js';

export const SignInParams = z.strictObject({ provider: z.enum(['apple', 'google']) });
export const SignInBody = z.strictObject({ idToken: z.string().min(10).max(8192) });
export const RefreshBody = z.strictObject({ refreshToken: z.string().min(20).max(256) });
// Pasted addresses often carry spaces; trim before checking the format.
const emailField = z.string().trim().max(254).pipe(z.email());
export const EmailStartBody = z.strictObject({ email: emailField });
export const EmailVerifyBody = z.strictObject({
  email: emailField,
  code: z.string().regex(/^\d{6}$/, 'must be 6 digits'),
});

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

  // Email codes: registered before /auth/:provider. Same answer for every address (no enumeration).
  router.post('/auth/email/start', limiter, validate({ body: EmailStartBody }), async (_req, res) => {
    const { body } = res.locals.validated as { body: z.infer<typeof EmailStartBody> };
    await deps.auth.startEmail(body.email);
    sendData(res, { sent: true }, { status: 202 });
  });
  const verifyLimiter = createRateLimiter({ windowMs: 15 * 60_000, max: 10 });
  router.post(
    '/auth/email/verify',
    limiter,
    verifyLimiter,
    validate({ body: EmailVerifyBody }),
    async (_req, res) => {
      const { body } = res.locals.validated as { body: z.infer<typeof EmailVerifyBody> };
      sendData(res, toSessionView(await deps.auth.verifyEmail(body.email, body.code)));
    },
  );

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
