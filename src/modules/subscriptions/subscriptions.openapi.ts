import type { OpenAPIRegistry } from '@asteasolutions/zod-to-openapi';
import { authErrors, bearer } from '../../openapi/common.js';
import { dataEnvelope, errorResponse, z } from '../../openapi/registry.js';

export const CapabilitiesSchema = z
  .object({
    incomingLikesList: z.boolean(),
    undoLastPass: z.boolean(),
    expandedCuratedQueue: z.boolean(),
    aiDatePlanner: z.boolean(),
    sparkCoach: z.boolean(),
  })
  .openapi('Capabilities');

/** Plan 18: why Spark Coach is or isn't offered for this request (sparkCoach and aiDatePlanner are false otherwise). */
export const AvailabilitySchema = z
  .object({ sparkCoach: z.enum(['available', 'region-unsupported', 'region-unknown']) })
  .openapi('Availability', {
    description:
      'Spark Coach is offered only where OpenAI supports it, judged from the request IP country and the X-Store-Country header.',
  });

/** Plan 18: the App Store / Play account country (alpha-2 or alpha-3), from RevenueCat `getStorefront()`. */
export const storeCountryHeader = {
  name: 'X-Store-Country',
  in: 'header' as const,
  required: false,
  schema: { type: 'string' as const, example: 'GBR' },
  description:
    'The store account country. Missing or unreadable means Spark Coach is unavailable (region-unknown).',
};

const Window = z.object({ daily: z.number().int().optional(), monthly: z.number().int().optional() });
const PlanEntry = z.object({
  limits: z.object({ likes: Window, undo: Window, sparkCoach: Window }),
  capabilities: CapabilitiesSchema,
});
export const PlanCatalogSchema = z
  .object({ planVersion: z.string(), free: PlanEntry, plus: PlanEntry })
  .openapi('PlanCatalog', {
    description: 'Both plans, so the paywall can show what Plus adds. Same names as /usage/me.',
  });

const SubscriptionSchema = z
  .object({
    plan: z.enum(['free', 'plus']),
    state: z.enum(['never_subscribed', 'active', 'grace_period', 'billing_issue', 'expired']),
    activeEntitlements: z.array(z.string()),
    expiresAt: z.string().nullable(),
    willRenew: z.boolean().nullable().openapi({ description: 'null when the store has not reported it.' }),
    lastVerifiedAt: z.string().nullable(),
    stale: z.boolean().openapi({
      description: 'True when served from a previously verified snapshot during a provider outage.',
    }),
    capabilities: CapabilitiesSchema,
    availability: AvailabilitySchema,
    usageUrl: z.string(),
    catalog: PlanCatalogSchema,
  })
  .openapi('Subscription');

const unavailable = errorResponse(
  'PREMIUM_STATE_UNAVAILABLE: the plan cannot be confirmed right now. Free features keep working.',
);

export function registerSubscriptionsDocs(registry: OpenAPIRegistry) {
  const ok = {
    description: 'Verified subscription state',
    content: { 'application/json': { schema: dataEnvelope(SubscriptionSchema) } },
  };
  registry.registerPath({
    method: 'get',
    path: '/api/v1/subscriptions/me',
    tags: ['Subscriptions'],
    summary: 'Verified subscription state',
    description:
      'Server-verified with RevenueCat (cached up to 5 minutes). Client purchase claims are never trusted.',
    security: bearer,
    parameters: [storeCountryHeader],
    responses: { 200: ok, ...authErrors, 503: unavailable },
  });
  registry.registerPath({
    method: 'post',
    path: '/api/v1/subscriptions/sync',
    tags: ['Subscriptions'],
    summary: 'Re-verify with RevenueCat',
    description:
      'Call after an SDK purchase or restore, then use the response. Idempotent; rate-limited per user. Takes no body.',
    security: bearer,
    parameters: [storeCountryHeader],
    responses: { 200: ok, ...authErrors, 503: unavailable },
  });
}
