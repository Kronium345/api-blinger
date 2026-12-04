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
