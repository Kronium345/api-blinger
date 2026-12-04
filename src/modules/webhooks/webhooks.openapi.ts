import type { OpenAPIRegistry } from '@asteasolutions/zod-to-openapi';
import { dataEnvelope, errorResponse, z } from '../../openapi/registry.js';

export function registerWebhooksDocs(registry: OpenAPIRegistry) {
  registry.registerPath({
    method: 'post',
    path: '/api/v1/webhooks/revenuecat',
    tags: ['Webhooks'],
    summary: 'RevenueCat webhook receiver',
    description:
      'For RevenueCat only. The Authorization header must equal REVENUECAT_WEBHOOK_AUTH exactly. 200 means the event was stored; ' +
      'duplicates return 200 without repeating work. State is reconciled from the RevenueCat API, not from event contents.',
    request: {
      headers: z.object({ authorization: z.string() }),
      body: {
        content: {
          'application/json': {
            schema: z.object({ api_version: z.string(), event: z.record(z.string(), z.unknown()) }),
          },
        },
      },
    },
    responses: {
      200: {
        description: 'Stored',
        content: {
          'application/json': {
            schema: dataEnvelope(
              z.object({ received: z.literal(true), outcome: z.enum(['queued', 'duplicate', 'ignored']) }),
            ),
          },
        },
      },
      401: errorResponse('Wrong or missing Authorization value.'),
      503: errorResponse('Receiver not configured or storage unavailable (RevenueCat retries).'),
    },
  });
}
