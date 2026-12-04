import type { OpenAPIRegistry } from '@asteasolutions/zod-to-openapi';
import { authErrors, bearer } from '../../openapi/common.js';
import { dataEnvelope, errorResponse, z } from '../../openapi/registry.js';
import { REPORT_REASONS } from './safety.model.js';

const json = (schema: z.ZodType) => ({ content: { 'application/json': { schema } } });

export function registerSafetyDocs(registry: OpenAPIRegistry) {
  registry.registerPath({
    method: 'get',
    path: '/api/v1/blocks',
    tags: ['Safety'],
    summary: 'Members you blocked',
    security: bearer,
    responses: {
      200: {
        description: 'Blocks',
        ...json(
          dataEnvelope(
            z.object({
              items: z.array(
                z.object({
                  blockedId: z.string(),
                  displayName: z.string().nullable(),
                  blockedAt: z.string(),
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
    method: 'post',
    path: '/api/v1/blocks',
    tags: ['Safety'],
    summary: 'Block a member',
    description:
      'Hides both of you from each other everywhere and ends any match. Idempotent. Free for everyone.',
    security: bearer,
    request: { body: json(z.object({ targetId: z.string() })) },
    responses: {
      201: { description: 'Blocked', ...json(dataEnvelope(z.object({ blockedId: z.string() }))) },
      404: errorResponse('Member not found.'),
      422: errorResponse('You cannot block yourself.'),
      ...authErrors,
    },
  });
  registry.registerPath({
    method: 'delete',
    path: '/api/v1/blocks/{targetId}',
    tags: ['Safety'],
    summary: 'Unblock',
    description: 'An ended match is not restored.',
    security: bearer,
    request: { params: z.object({ targetId: z.string() }) },
    responses: { 204: { description: 'Unblocked (also when not blocked).' }, ...authErrors },
  });
  registry.registerPath({
    method: 'post',
    path: '/api/v1/reports',
    tags: ['Safety'],
    summary: 'Report a member',
    description: 'Stored for moderation and also blocks the member.',
    security: bearer,
    request: {
      body: json(
        z.object({
          targetId: z.string(),
          reason: z.enum(REPORT_REASONS),
          details: z.string().max(1000).optional(),
          messageId: z.string().optional().openapi({
            description:
              'A chat message from the reported member. It and up to 10 messages before it are kept with the report.',
          }),
        }),
      ),
    },
    responses: {
      201: {
        description: 'Received',
        ...json(dataEnvelope(z.object({ reportId: z.string(), status: z.literal('received') }))),
      },
      404: errorResponse('Member not found, or the message is not theirs in an active match with you.'),
      ...authErrors,
    },
  });
}
