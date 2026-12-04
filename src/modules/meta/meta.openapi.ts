import type { OpenAPIRegistry } from '@asteasolutions/zod-to-openapi';
import { dataEnvelope, errorResponse, z } from '../../openapi/registry.js';

const ApiInfoSchema = z.object({ name: z.string(), apiVersion: z.literal('v1') }).openapi('ApiInfo');

export function registerMetaDocs(registry: OpenAPIRegistry) {
  registry.registerPath({
    method: 'get',
    path: '/api/v1',
    tags: ['Meta'],
    summary: 'API version information',
    responses: {
      200: {
        description: 'API info',
        content: { 'application/json': { schema: dataEnvelope(ApiInfoSchema) } },
      },
      429: errorResponse('Rate limited. See Retry-After.'),
    },
  });
}
