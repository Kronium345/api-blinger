import type { OpenAPIRegistry } from '@asteasolutions/zod-to-openapi';
import { authErrors, bearer } from '../../openapi/common.js';
import { dataEnvelope, errorResponse, z } from '../../openapi/registry.js';

const MeSchema = z
  .object({
    id: z.string().openapi({ description: 'Opaque internal user ID.' }),
    billingId: z.uuid().openapi({
      description: 'Opaque RevenueCat customer ID. Pass to Purchases.logIn(); never send it to this API.',
    }),
    status: z.enum(['pending', 'active', 'suspended', 'deleting', 'deleted']),
    onboarding: z.object({ profileComplete: z.boolean() }),
    eligibility: z.object({
      adult: z.enum(['unverified', 'verified', 'failed']),
      adultVerifiedAt: z.string().nullable(),
    }),
    createdAt: z.string(),
  })
  .openapi('Me');

const DeletionSchema = z
  .object({
    status: z.literal('deleting'),
    requestedAt: z.string(),
    subscriptionNotice: z.string(),
    manageSubscription: z.object({ ios: z.url(), android: z.url() }),
  })
  .openapi('AccountDeletion');

export function registerUsersDocs(registry: OpenAPIRegistry) {
  registry.registerPath({
    method: 'get',
    path: '/api/v1/users/me',
    tags: ['Account'],
    summary: 'Own account',
    description:
      'Creates the account on first sign-in. Returns the opaque billing ID used as the RevenueCat app user ID.',
    security: bearer,
    responses: {
      200: { description: 'Account', content: { 'application/json': { schema: dataEnvelope(MeSchema) } } },
      ...authErrors,
    },
  });
  registry.registerPath({
    method: 'delete',
    path: '/api/v1/users/me',
    tags: ['Account'],
    summary: 'Delete own account',
    description:
      'Requires a recent sign-in. Disables the account immediately and deletes it asynchronously. Does not cancel store subscriptions.',
    security: bearer,
    responses: {
      202: {
        description: 'Deletion started',
        content: { 'application/json': { schema: dataEnvelope(DeletionSchema) } },
      },
      ...authErrors,
      401: errorResponse('UNAUTHENTICATED, or REAUTH_REQUIRED when the sign-in is not recent.'),
    },
  });
}
