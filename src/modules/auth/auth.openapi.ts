import type { OpenAPIRegistry } from '@asteasolutions/zod-to-openapi';
import { dataEnvelope, errorResponse, z } from '../../openapi/registry.js';

const SessionSchema = z
  .object({
    accessToken: z.string().openapi({ description: 'Bearer token, valid 15 minutes.' }),
    accessTokenExpiresAt: z.string(),
    refreshToken: z
      .string()
      .openapi({ description: 'Single use. Store only in secure storage. Valid 30 days.' }),
    refreshTokenExpiresAt: z.string(),
    tokenType: z.literal('Bearer'),
    userId: z.string().openapi({ description: 'Own opaque user ID, as in GET /users/me.' }),
  })
  .openapi('Session');

const json = (schema: z.ZodType) => ({ content: { 'application/json': { schema } } });

export function registerAuthDocs(registry: OpenAPIRegistry) {
  registry.registerPath({
    method: 'post',
    path: '/api/v1/auth/{provider}',
    tags: ['Auth'],
    summary: 'Sign in with Apple or Google',
    description:
      'Verifies the provider ID token (signature, issuer, audience, expiry), finds or creates the account and starts a session. A fresh sign-in also satisfies the recent-auth check for account deletion.',
    request: {
      params: z.object({ provider: z.enum(['apple', 'google']) }),
      body: json(z.object({ idToken: z.string() })),
    },
    responses: {
      200: { description: 'Session', ...json(dataEnvelope(SessionSchema)) },
      401: errorResponse('The ID token could not be verified (UNAUTHENTICATED).'),
      403: errorResponse('Account suspended or deleted (ACCOUNT_DISABLED).'),
      429: errorResponse('Rate limited.'),
      503: errorResponse('Sign-in is not configured or the provider is unreachable.'),
    },
  });
  const emailSchema = z.string().openapi({ format: 'email' });
  const passwordSchema = z
    .string()
    .min(10)
    .max(128)
    .openapi({ description: '10–128 characters. Not trimmed. Stored only as a bcrypt hash.' });
  const codeSchema = z.string().openapi({ pattern: '^[0-9]{6}$' });
  const accepted = { description: 'Accepted', ...json(dataEnvelope(z.object({ sent: z.literal(true) }))) };
  const mailOff = errorResponse(
    'FEATURE_DISABLED (email accounts off) or SERVICE_UNAVAILABLE (email could not be sent).',
  );
  registry.registerPath({
    method: 'post',
    path: '/api/v1/auth/email/signup',
    tags: ['Auth'],
    summary: 'Start an email account',
    description:
      'Always 202 with the same body. A new address gets a 6-digit code (10 minutes) to confirm; an address that already has an account gets an email saying so instead. Nothing is created until /signup/confirm. Per-address send limits apply silently.',
    request: { body: json(z.object({ email: emailSchema, password: passwordSchema })) },
    responses: {
      202: accepted,
      400: errorResponse('VALIDATION_ERROR.'),
      429: errorResponse('RATE_LIMITED.'),
      503: mailOff,
    },
  });
  registry.registerPath({
    method: 'post',
    path: '/api/v1/auth/email/signup/confirm',
    tags: ['Auth'],
    summary: 'Confirm the code and create the account',
    request: { body: json(z.object({ email: emailSchema, code: codeSchema })) },
    responses: {
      200: { description: 'Session', ...json(dataEnvelope(SessionSchema)) },
      400: errorResponse('INVALID_CODE (wrong, expired or used) or VALIDATION_ERROR.'),
      429: errorResponse('CODE_ATTEMPTS (5 wrong tries) or RATE_LIMITED.'),
    },
  });
  registry.registerPath({
    method: 'post',
    path: '/api/v1/auth/email/signin',
    tags: ['Auth'],
    summary: 'Sign in with email and password',
    description:
      'A wrong password and an unknown address give the same 401. After 10 wrong passwords for one address in 15 minutes, 429 TOO_MANY_ATTEMPTS for that address. A fresh sign-in satisfies the recent-auth check for account deletion.',
    request: { body: json(z.object({ email: emailSchema, password: passwordSchema })) },
    responses: {
      200: { description: 'Session', ...json(dataEnvelope(SessionSchema)) },
      401: errorResponse('INVALID_CREDENTIALS.'),
      403: errorResponse('ACCOUNT_DISABLED.'),
      429: errorResponse('TOO_MANY_ATTEMPTS or RATE_LIMITED.'),
    },
  });
  registry.registerPath({
    method: 'post',
    path: '/api/v1/auth/email/forgot',
    tags: ['Auth'],
    summary: 'Email a password reset code',
    description: 'Always 202. A code (10 minutes) is sent only if the address has an email account.',
    request: { body: json(z.object({ email: emailSchema })) },
    responses: {
      202: accepted,
      400: errorResponse('VALIDATION_ERROR.'),
      429: errorResponse('RATE_LIMITED.'),
      503: mailOff,
    },
  });
  registry.registerPath({
    method: 'post',
    path: '/api/v1/auth/email/reset',
    tags: ['Auth'],
    summary: 'Set a new password with the reset code',
    description: 'Ends every existing session for the account and returns a new one.',
    request: { body: json(z.object({ email: emailSchema, code: codeSchema, password: passwordSchema })) },
    responses: {
      200: { description: 'Session', ...json(dataEnvelope(SessionSchema)) },
      400: errorResponse('INVALID_CODE or VALIDATION_ERROR.'),
      403: errorResponse('ACCOUNT_DISABLED.'),
      429: errorResponse('CODE_ATTEMPTS or RATE_LIMITED.'),
    },
  });
  registry.registerPath({
    method: 'post',
    path: '/api/v1/auth/refresh',
    tags: ['Auth'],
    summary: 'Rotate the refresh token',
    description:
      'Returns a new access and refresh token; the old refresh token stops working. Reusing an old refresh token ends every session it led to.',
    request: { body: json(z.object({ refreshToken: z.string() })) },
    responses: {
      200: { description: 'Session', ...json(dataEnvelope(SessionSchema)) },
      401: errorResponse('The session has ended (UNAUTHENTICATED). Sign in again.'),
      429: errorResponse('Rate limited.'),
    },
  });
  registry.registerPath({
    method: 'post',
    path: '/api/v1/auth/logout',
    tags: ['Auth'],
    summary: 'End this session',
    request: { body: json(z.object({ refreshToken: z.string() })) },
    responses: {
      204: { description: 'Signed out (also for unknown tokens).' },
      429: errorResponse('Rate limited.'),
    },
  });
}
