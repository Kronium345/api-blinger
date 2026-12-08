import type { OpenAPIRegistry } from '@asteasolutions/zod-to-openapi';
import { authErrors, bearer } from '../../openapi/common.js';
import { dataEnvelope, z } from '../../openapi/registry.js';
import {
  AvailabilitySchema,
  CapabilitiesSchema,
  storeCountryHeader,
} from '../subscriptions/subscriptions.openapi.js';

const QuotaSchema = z
  .object({
    limit: z.number().int(),
    used: z.number().int(),
    remaining: z.number().int(),
    resetAt: z.string(),
  })
  .openapi('Quota');
const WindowsSchema = z.object({ daily: QuotaSchema.optional(), monthly: QuotaSchema.optional() });

const UsageSchema = z
  .object({
    planVersion: z.string(),
    plan: z.enum(['free', 'plus']),
    premiumState: z.string(),
    passesMetered: z.literal(false),
    quotas: z.object({ likes: WindowsSchema, undo: WindowsSchema, sparkCoach: WindowsSchema }),
    capabilities: CapabilitiesSchema,
    availability: AvailabilitySchema,
  })
  .openapi('Usage');

export function registerUsageDocs(registry: OpenAPIRegistry) {
  registry.registerPath({
    method: 'get',
    path: '/api/v1/usage/me',
    tags: ['Usage'],
    summary: 'Quotas and feature availability',
    description:
      'UTC daily/monthly windows. Free: 25 likes/day, 3 Spark Coach/month. Plus: 75 likes/day, 5 undos/day, 40 Spark Coach/month (max 8/day).',
    security: bearer,
    parameters: [storeCountryHeader],
    responses: {
      200: { description: 'Usage', content: { 'application/json': { schema: dataEnvelope(UsageSchema) } } },
      ...authErrors,
    },
  });
}
