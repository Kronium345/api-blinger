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
    lastMessage: z
      .object({ body: z.string(), fromMe: z.boolean(), sentAt: z.string() })
      .nullable()
      .openapi({ description: 'Preview of the latest message (up to 120 characters), or null.' }),
    unread: z
      .boolean()
      .openapi({ description: 'The latest message is from them and you have not opened the chat since.' }),
  })
  .openapi('MatchSummary');

const MessageSchema = z
  .object({
    id: z.string(),
    from: z.enum(['me', 'them']),
    body: z.string(),
    sentAt: z.string(),
    clientId: z.string().optional().openapi({ description: 'Only on your own messages.' }),
  })
  .openapi('Message');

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
      'Most recent activity (latest message, else when you matched) first, up to 30 a page. Free for everyone. Needs a finished profile (409 PROFILE_REQUIRED). Limited per member (90 a minute with the other chat reads).',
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
    path: '/api/v1/matches/unread-count',
    tags: ['Matches'],
    summary: 'How many conversations have unread messages',
    security: bearer,
    responses: {
      200: { description: 'Count', ...json(dataEnvelope(z.object({ count: z.number().int() }))) },
      ...authErrors,
    },
  });
  registry.registerPath({
    method: 'get',
    path: '/api/v1/matches/{matchId}/messages',
    tags: ['Matches'],
    summary: 'Messages in a match',
    description:
      'Newest first, 50 a page. `before` pages back through history; `after` returns only newer messages (for polling every few seconds). Reading marks the conversation read for you; the other member never sees whether you have read it.',
    security: bearer,
    request: {
      params: matchId,
      query: z.object({ before: z.string().optional(), after: z.string().optional() }),
    },
    responses: {
      200: {
        description: 'Page',
        ...json(dataEnvelope(z.object({ items: z.array(MessageSchema), nextCursor: z.string().nullable() }))),
      },
      404: notFound,
      ...authErrors,
    },
  });
  registry.registerPath({
    method: 'post',
    path: '/api/v1/matches/{matchId}/messages',
    tags: ['Matches'],
    summary: 'Send a message',
    description:
      'Text only, 1–1000 characters. Links and blocked words are refused; contact details are allowed. Free and unmetered, but at most 10 in a row before the other member replies and 20 a minute. A retry with the same `clientId` returns the stored message.',
    security: bearer,
    request: { params: matchId, body: json(z.object({ body: z.string(), clientId: z.string() })) },
    responses: {
      201: { description: 'Sent', ...json(dataEnvelope(MessageSchema)) },
      400: errorResponse('VALIDATION_ERROR or INVALID_TEXT (details.field = body).'),
      404: notFound,
      ...authErrors,
      429: errorResponse('MESSAGE_LIMIT (wait for a reply) or RATE_LIMITED.'),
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
      'Ends the match for both members, permanently; the other member is not notified. Break the Ice answers and messages are deleted. Idempotent.',
    security: bearer,
    parameters: [idempotencyHeader],
    request: { params: matchId },
    responses: { 204: { description: 'Unmatched' }, 404: notFound, ...authErrors },
  });
}
