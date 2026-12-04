import { errorResponse } from './registry.js';

/** Errors shared by every authenticated route. */
export const authErrors = {
  401: errorResponse('Missing, invalid or expired access token (UNAUTHENTICATED).'),
  403: errorResponse('Account suspended or deleted (ACCOUNT_DISABLED).'),
  429: errorResponse('Rate limited. See Retry-After.'),
} as const;

export const bearer = [{ bearerAuth: [] }];

export const idempotencyHeader = {
  name: 'Idempotency-Key',
  in: 'header' as const,
  required: true,
  description:
    'Client-generated key (8-128 chars). Retrying with the same key and body replays the result without using allowance again.',
  schema: { type: 'string' as const, minLength: 8, maxLength: 128 },
};
