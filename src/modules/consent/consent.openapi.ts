import type { OpenAPIRegistry } from '@asteasolutions/zod-to-openapi';
import { authErrors, bearer } from '../../openapi/common.js';
import { dataEnvelope, errorResponse, z } from '../../openapi/registry.js';
import { IDENTITY_OPTIONS } from './consent.model.js';

const json = (schema: z.ZodType) => ({ content: { 'application/json': { schema } } });

const SelfIdentificationSchema = z
  .object({
    answer: z.object({ identities: z.array(z.enum(IDENTITY_OPTIONS)), updatedAt: z.string() }).nullable(),
    options: z.array(z.enum(IDENTITY_OPTIONS)),
    consentVersion: z.string().openapi({ description: 'Send this back when saving.' }),
  })
  .openapi('SelfIdentification');

export function registerConsentDocs(registry: OpenAPIRegistry) {
  registry.registerPath({
    method: 'get',
    path: '/api/v1/me/consents',
    tags: ['Profiles'],
    summary: 'Your consent history',
    security: bearer,
    responses: {
      200: {
        description: 'Consent records, newest first',
        ...json(
          dataEnvelope(
            z.object({
              items: z.array(
                z.object({
                  id: z.string(),
                  purpose: z.enum(['self-identification']),
                  version: z.string(),
                  grantedAt: z.string(),
                  withdrawnAt: z.string().nullable(),
                }),
              ),
            }),
          ),
        ),
      },
      ...authErrors,
    },
  });
  registry.registerPath({
    method: 'get',
    path: '/api/v1/me/self-identification',
    tags: ['Profiles'],
    summary: 'Your optional self-identification (only you can read it)',
    description:
      'Special category data held only under explicit consent. Never shown on profiles and never used for discovery, matching, AI, analytics or notifications.',
    security: bearer,
    responses: {
      200: { description: 'Answer or null', ...json(dataEnvelope(SelfIdentificationSchema)) },
      ...authErrors,
    },
  });
  registry.registerPath({
    method: 'put',
    path: '/api/v1/me/self-identification',
    tags: ['Profiles'],
    summary: 'Save your self-identification with explicit consent',
    security: bearer,
    request: {
      body: json(
        z.object({ identities: z.array(z.enum(IDENTITY_OPTIONS)).min(1), consentVersion: z.string() }),
      ),
    },
    responses: {
      200: { description: 'Saved', ...json(dataEnvelope(SelfIdentificationSchema)) },
      400: errorResponse('VALIDATION_ERROR'),
      409: errorResponse('CONSENT_OUTDATED: show the current explanation (details.version) and ask again.'),
      ...authErrors,
    },
  });
  registry.registerPath({
    method: 'delete',
    path: '/api/v1/me/self-identification',
    tags: ['Profiles'],
    summary: 'Withdraw consent and delete your answer now',
    security: bearer,
    responses: {
      204: { description: 'Withdrawn and deleted (also when there was nothing saved)' },
      ...authErrors,
    },
  });
}
