import type { OpenAPIRegistry } from '@asteasolutions/zod-to-openapi';
import { authErrors, bearer } from '../../openapi/common.js';
import { dataEnvelope, errorResponse, z } from '../../openapi/registry.js';
import { AGE_STATUSES, STORE_AGE_SIGNALS } from './age-assurance.rules.js';

const json = (schema: z.ZodType) => ({ content: { 'application/json': { schema } } });

const AgeStatusSchema = z.object({ status: z.enum(AGE_STATUSES) }).openapi('AgeAssuranceStatus', {
  description:
    'not_required and passed may use discovery, likes, matches and chat; check_required, pending, needs_review and blocked get 403 AGE_ASSURANCE_REQUIRED there; underage gets 403 UNDERAGE.',
});

export function registerAgeAssuranceDocs(registry: OpenAPIRegistry) {
  registry.registerPath({
    method: 'get',
    path: '/api/v1/age-assurance/me',
    tags: ['Age assurance'],
    summary: 'Whether you need to confirm you’re 18+ (plan 22)',
    description:
      'The backend rules decide (declared age under AGE_CHECK_UNDER, a store under-18 signal, an open underage report or a moderator request; or everyone in AGE_ASSURANCE_MODE=everyone). While a check is pending, polling also reads the result from the provider.',
    security: bearer,
    responses: { 200: { description: 'Status', ...json(dataEnvelope(AgeStatusSchema)) }, ...authErrors },
  });
  registry.registerPath({
    method: 'post',
    path: '/api/v1/age-assurance/session',
    tags: ['Age assurance'],
    summary: 'Start or resume your photo-ID check',
    description:
      'Returns a token for the provider SDK (ID document, liveness and a face match). An unfinished check is resumed at no cost. Blinger never receives the images.',
    security: bearer,
    responses: {
      200: { description: 'SDK token', ...json(dataEnvelope(z.object({ sessionToken: z.string() }))) },
      409: errorResponse('AGE_ASSURANCE_PENDING (a person is checking) or no check needed'),
      503: errorResponse('The monthly check budget is reached (try again tomorrow), or checks are off'),
      ...authErrors,
      403: errorResponse('UNDERAGE, or ACCOUNT_DISABLED'),
      429: errorResponse('RATE_LIMITED: 3 checks a day, 6 in total, then support helps'),
    },
  });
  registry.registerPath({
    method: 'post',
    path: '/api/v1/age-assurance/signal',
    tags: ['Age assurance'],
    summary: 'The store’s age range, if you agreed to share it',
    description: 'Used for this decision and not kept. Only under18 changes anything (blocked).',
    security: bearer,
    request: { body: json(z.object({ storeAgeSignal: z.enum(STORE_AGE_SIGNALS) })) },
    responses: { 200: { description: 'Status', ...json(dataEnvelope(AgeStatusSchema)) }, ...authErrors },
  });
  registry.registerPath({
    method: 'post',
    path: '/api/v1/age-assurance/webhook',
    tags: ['Age assurance'],
    summary: 'Provider webhook (Didit)',
    description:
      'Signed with HMAC-SHA256 over the raw body (X-Signature, X-Timestamp within 300 s). Only the session id is read; the result is re-read from the provider.',
    responses: {
      200: { description: 'Received', ...json(dataEnvelope(z.object({ received: z.boolean() }))) },
      401: errorResponse('Bad or stale signature'),
    },
  });
}
