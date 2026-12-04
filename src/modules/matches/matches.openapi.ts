import type { OpenAPIRegistry } from '@asteasolutions/zod-to-openapi';
import { authErrors, bearer, idempotencyHeader } from '../../openapi/common.js';
import { dataEnvelope, errorResponse, z } from '../../openapi/registry.js';
import { ProfileSchema } from '../matching/matching.openapi.js';

const json = (schema: z.ZodType) => ({ content: { 'application/json': { schema } } });
const matchId = z.object({ matchId: z.string() });

const IcebreakerSchema = z
  .object({
    promptId: z.string(),
    question: z.string(),
    myAnswer: z.string().nullable(),
    theyAnswered: z
      .boolean()
      .openapi({ description: 'Whether they have answered; never what, until you have too.' }),
    theirAnswer: z.string().nullable().openapi({ description: 'Only when both members have answered.' }),
  })
  .openapi('Icebreaker');

const MatchSummarySchema = z
  .object({
    matchId: z.string(),
    matchedAt: z.string(),
    profile: ProfileSchema,
    icebreaker: z.object({ status: z.enum(['your_turn', 'waiting', 'revealed']) }),
  })
  .openapi('MatchSummary');

const MatchDetailSchema = z
  .object({
    matchId: z.string(),
    matchedAt: z.string(),
    profile: ProfileSchema,
    icebreaker: IcebreakerSchema,
  })
  .openapi('MatchDetail');

const notFound = errorResponse(
  'NOT_FOUND: not your match, ended, or blocked (indistinguishable on purpose).',
);

export function registerMatchesDocs(registry: OpenAPIRegistry) {
  registry.registerPath({
    method: 'get',
    path: '/api/v1/matches',
    tags: ['Matches'],
    summary: 'Your active matches',
    description:
      'Newest first, up to 30 a page. Free for everyone. Needs a finished profile (409 PROFILE_REQUIRED).',
    security: bearer,
    request: { query: z.object({ cursor: z.string().optional() }) },
    responses: {
      200: {
        description: 'Page',
        ...json(
          dataEnvelope(z.object({ items: z.array(MatchSummarySchema), nextCursor: z.string().nullable() })),
        ),
      },
      409: errorResponse('PROFILE_REQUIRED: finish onboarding first.'),
      ...authErrors,
    },
  });
  registry.registerPath({
    method: 'get',
    path: '/api/v1/matches/{matchId}',
    tags: ['Matches'],
    summary: 'One match, with Break the Ice',
    security: bearer,
    request: { params: matchId },
    responses: {
      200: { description: 'Match', ...json(dataEnvelope(MatchDetailSchema)) },
      404: notFound,
      ...authErrors,
    },
  });
  registry.registerPath({
    method: 'put',
    path: '/api/v1/matches/{matchId}/icebreaker',
    tags: ['Matches'],
    summary: 'Answer Break the Ice',
    description:
      'One answer each (1–300 characters), never edited. Their answer is returned only once both have answered. A retry with the same text returns the current state.',
    security: bearer,
    parameters: [idempotencyHeader],
    request: { params: matchId, body: json(z.object({ answer: z.string() })) },
    responses: {
      200: { description: 'Break the Ice state', ...json(dataEnvelope(IcebreakerSchema)) },
      400: errorResponse('VALIDATION_ERROR or INVALID_TEXT (details.field = answer).'),
      404: notFound,
      409: errorResponse('ALREADY_ANSWERED.'),
      ...authErrors,
    },
  });
  registry.registerPath({
    method: 'post',
    path: '/api/v1/matches/{matchId}/unmatch',
    tags: ['Matches'],
    summary: 'Unmatch',
    description:
      'Ends the match for both members, permanently; the other member is not notified. Break the Ice answers are deleted. Idempotent.',
    security: bearer,
    parameters: [idempotencyHeader],
    request: { params: matchId },
    responses: { 204: { description: 'Unmatched' }, 404: notFound, ...authErrors },
  });
}
