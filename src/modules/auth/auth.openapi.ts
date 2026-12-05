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
  registry.registerPath({
    method: 'post',
    path: '/api/v1/auth/email/start',
    tags: ['Auth'],
    summary: 'Email a 6-digit sign-in code',
    description:
      'Always 202 with the same body, whether or not the address has an account. Past 3 codes in 15 minutes or 10 in an hour for one address, nothing more is sent (still 202). A new code replaces the previous one; codes last 10 minutes.',
    request: { body: json(z.object({ email: z.string().openapi({ format: 'email' }) })) },
    responses: {
      202: { description: 'Accepted', ...json(dataEnvelope(z.object({ sent: z.literal(true) }))) },
      400: errorResponse('VALIDATION_ERROR.'),
      429: errorResponse('RATE_LIMITED (per IP).'),
      503: errorResponse(
        'FEATURE_DISABLED (email sign-in off) or SERVICE_UNAVAILABLE (email could not be sent).',
      ),
    },
  });
  registry.registerPath({
    method: 'post',
    path: '/api/v1/auth/email/verify',
    tags: ['Auth'],
    summary: 'Sign in with an email code',
    description:
      'Single use. Five wrong tries end the code (429 CODE_ATTEMPTS). The first success creates the account. Same session as the provider sign-in.',
    request: {
      body: json(
        z.object({
          email: z.string().openapi({ format: 'email' }),
          code: z.string().openapi({ pattern: '^[0-9]{6}$' }),
        }),
      ),
    },
    responses: {
      200: { description: 'Session', ...json(dataEnvelope(SessionSchema)) },
      400: errorResponse('INVALID_CODE (wrong, expired or used) or VALIDATION_ERROR.'),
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
