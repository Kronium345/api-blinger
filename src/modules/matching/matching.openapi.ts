import type { OpenAPIRegistry } from '@asteasolutions/zod-to-openapi';
import { authErrors, bearer, idempotencyHeader } from '../../openapi/common.js';
import { dataEnvelope, errorResponse, z } from '../../openapi/registry.js';

export const ProfileSchema = z
  .object({
    id: z.string(),
    displayName: z.string(),
    age: z.number().int().openapi({ description: 'Age only; date of birth is never sent.' }),
    areaLabel: z.string().openapi({ description: 'Coarse area; never coordinates.' }),
    bio: z.string(),
    goals: z.array(z.enum(['long-term', 'something-casual', 'new-friends', 'figuring-it-out'])),
    interests: z.array(z.string()),
    prompt: z.object({ question: z.string(), answer: z.string() }).optional(),
    photos: z.array(z.object({ id: z.string(), url: z.string(), alt: z.string() })),
    illustration: z.object({ seed: z.number() }).optional(),
    isFixture: z.boolean().openapi({ description: 'FICTIONAL seed profile; never served in production.' }),
  })
  .openapi('Profile');

const json = (schema: z.ZodType) => ({ content: { 'application/json': { schema } } });

export function registerMatchingDocs(registry: OpenAPIRegistry) {
  registry.registerPath({
    method: 'get',
    path: '/api/v1/profiles/me',
    tags: ['Discovery'],
    summary: 'Own profile (what Common Ground compares)',
    security: bearer,
    responses: {
      200: {
        description: 'Profile',
        ...json(
          dataEnvelope(
            z.object({
              id: z.string(),
              displayName: z.string(),
              goals: z.array(z.string()),
              interests: z.array(z.string()),
            }),
          ),
        ),
      },
      404: errorResponse('PROFILE_NOT_FOUND: no profile yet.'),
      ...authErrors,
    },
  });
  registry.registerPath({
    method: 'get',
    path: '/api/v1/discovery',
    tags: ['Discovery'],
    summary: 'Profiles to consider',
    description:
      'Excludes you, anyone you already liked or passed, and blocks in either direction. Up to 10 a page (20 with expandedCuratedQueue).',
    security: bearer,
    request: { query: z.object({ cursor: z.string().optional(), limit: z.number().int().optional() }) },
    responses: {
      200: {
        description: 'Page',
        ...json(dataEnvelope(z.object({ items: z.array(ProfileSchema), nextCursor: z.string().nullable() }))),
      },
      ...authErrors,
    },
  });
  registry.registerPath({
    method: 'post',
    path: '/api/v1/likes',
    tags: ['Discovery'],
    summary: 'Like or pass',
    description: 'Likes use the daily like allowance; passes are unlimited. A mutual like creates one match.',
    security: bearer,
    parameters: [idempotencyHeader],
    request: {
      body: json(z.object({ targetId: z.string(), action: z.enum(['like', 'pass']) })),
    },
    responses: {
      200: {
        description: 'Result',
        ...json(dataEnvelope(z.object({ matched: z.boolean(), matchId: z.string().nullable() }))),
      },
      404: errorResponse('The profile is not available.'),
      409: errorResponse('Already decided differently, or REQUEST_IN_PROGRESS.'),
      ...authErrors,
      429: errorResponse('QUOTA_EXCEEDED (details: feature, window, limit, resetAt) or rate limited.'),
    },
  });
  registry.registerPath({
    method: 'get',
    path: '/api/v1/likes/received',
    tags: ['Discovery'],
    summary: 'Who liked you',
    description:
      'Everyone gets the count; the list needs incomingLikesList (Plus), otherwise profiles is null.',
    security: bearer,
    responses: {
      200: {
        description: 'Received likes',
        ...json(
          dataEnvelope(z.object({ count: z.number().int(), profiles: z.array(ProfileSchema).nullable() })),
        ),
      },
      ...authErrors,
    },
  });
  registry.registerPath({
    method: 'post',
    path: '/api/v1/likes/undo',
    tags: ['Discovery'],
    summary: 'Bring back your last pass (Plus)',
    security: bearer,
    parameters: [idempotencyHeader],
    responses: {
      200: {
        description: 'The profile, back in discovery',
        ...json(dataEnvelope(z.object({ profile: ProfileSchema }))),
      },
      403: errorResponse('PLUS_REQUIRED, or ACCOUNT_DISABLED.'),
      422: errorResponse(
        'NOTHING_TO_UNDO: the last decision was not a pass, or that member is gone or blocked.',
      ),
      401: authErrors[401],
      429: errorResponse('QUOTA_EXCEEDED or rate limited.'),
    },
  });
}
