import type { OpenAPIRegistry } from '@asteasolutions/zod-to-openapi';
import { authErrors, bearer } from '../../openapi/common.js';
import { dataEnvelope, errorResponse, z } from '../../openapi/registry.js';
import { POLICY_CATEGORIES, REMOVABLE_PARTS } from './moderation.model.js';

const json = (schema: z.ZodType) => ({ content: { 'application/json': { schema } } });

const AppealView = z
  .object({ status: z.enum(['open', 'upheld', 'overturned']), reply: z.string().nullable() })
  .nullable()
  .openapi('AppealView');

export const ModerationState = z
  .object({
    state: z.enum(['ok', 'suspended', 'removal-pending']),
    action: z
      .object({
        id: z.string(),
        kind: z.enum(['suspend', 'ban']),
        category: z.enum(POLICY_CATEGORIES),
        endsAt: z.string().nullable().openapi({
          description:
            'Suspension: when it lifts (null = indefinite). Ban: when the account is deleted unless an appeal succeeds.',
        }),
        appeal: AppealView,
      })
      .nullable(),
    notices: z.array(
      z.object({
        id: z.string(),
        kind: z.enum(['warning', 'removed', 'appeal-outcome']),
        category: z.enum(POLICY_CATEGORIES),
        part: z.enum(REMOVABLE_PARTS).nullable(),
        createdAt: z.string(),
        appeal: AppealView,
      }),
    ),
  })
  .openapi('ModerationState');

export function registerModerationDocs(registry: OpenAPIRegistry) {
  registry.registerPath({
    method: 'get',
    path: '/api/v1/moderation/me',
    tags: ['Moderation'],
    summary: 'Your moderation state',
    description:
      'Suspension or pending ban, unseen warnings and removals, and appeal outcomes. Never who reported you or who decided. Available while suspended.',
    security: bearer,
    responses: { 200: { description: 'State', ...json(dataEnvelope(ModerationState)) }, ...authErrors },
  });
  registry.registerPath({
    method: 'post',
    path: '/api/v1/moderation/me/notices/{id}/seen',
    tags: ['Moderation'],
    summary: 'Dismiss a notice',
    security: bearer,
    request: { params: z.object({ id: z.string() }) },
    responses: { 204: { description: 'Dismissed (also when already dismissed).' }, ...authErrors },
  });
  registry.registerPath({
    method: 'post',
    path: '/api/v1/moderation/appeals',
    tags: ['Moderation'],
    summary: 'Appeal a decision',
    description: 'One appeal per decision, decided by a person. Available while suspended.',
    security: bearer,
    request: { body: json(z.object({ actionId: z.string(), text: z.string().min(1).max(1000) })) },
    responses: {
      201: {
        description: 'Received',
        ...json(dataEnvelope(z.object({ appealId: z.string(), status: z.literal('open') }))),
      },
      404: errorResponse('No such decision on your account.'),
      409: errorResponse('APPEAL_EXISTS (already appealed) or APPEAL_CLOSED (the decision has ended).'),
      422: errorResponse('INVALID_TEXT: links, handles, phone numbers or blocked words.'),
      ...authErrors,
    },
  });
}
