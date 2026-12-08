import type { OpenAPIRegistry } from '@asteasolutions/zod-to-openapi';
import { authErrors, bearer, idempotencyHeader } from '../../openapi/common.js';
import { dataEnvelope, errorResponse } from '../../openapi/registry.js';
import { aiInputSchemas, aiOutputSchemas, type SparkCoachFeature } from './ai.service.js';
import { storeCountryHeader } from '../subscriptions/subscriptions.openapi.js';

const SUMMARY: Record<SparkCoachFeature, string> = {
  'profile-coach': 'Suggest rewrites of your own bio',
  'conversation-coach': 'Suggest messages you can edit and send yourself',
  'date-planner': 'Suggest first-date activity types (Plus)',
};

export function registerAiDocs(registry: OpenAPIRegistry) {
  for (const feature of Object.keys(SUMMARY) as SparkCoachFeature[]) {
    registry.registerPath({
      method: 'post',
      path: `/api/v1/ai/${feature}`,
      tags: ['Spark Coach'],
      summary: SUMMARY[feature],
      description:
        'Uses one Spark Coach allowance only on success. AI suggestions are labelled `aiGenerated` and never sent automatically.',
      security: bearer,
      parameters: [idempotencyHeader, storeCountryHeader],
      request: { body: { content: { 'application/json': { schema: aiInputSchemas[feature] } } } },
      responses: {
        200: {
          description: 'Suggestions',
          content: { 'application/json': { schema: dataEnvelope(aiOutputSchemas[feature]) } },
        },
        400: errorResponse('VALIDATION_ERROR or IDEMPOTENCY_KEY_REQUIRED.'),
        ...authErrors,
        403: errorResponse(
          'PLUS_REQUIRED, ACCOUNT_DISABLED, or AI_REGION_UNAVAILABLE (details.reason unsupported|unknown: Spark Coach only where OpenAI supports it; no allowance used).',
        ),
        409: errorResponse('REQUEST_IN_PROGRESS for the same Idempotency-Key.'),
        422: errorResponse(
          "CONTENT_REJECTED (details.support = 'self-harm' when support should be offered) or IDEMPOTENCY_KEY_REUSED.",
        ),
        429: errorResponse('QUOTA_EXCEEDED (details.resetAt) or rate limited. See Retry-After.'),
        503: errorResponse(
          'FEATURE_DISABLED, AI_PAUSED (monthly AI budget reached; Retry-After = seconds to next month), provider unavailable (allowance not used) or PREMIUM_STATE_UNAVAILABLE.',
        ),
      },
    });
  }
}
