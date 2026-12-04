import type { OpenAPIRegistry } from '@asteasolutions/zod-to-openapi';
import { dataEnvelope, errorResponse, z } from '../../openapi/registry.js';

const LiveSchema = z.object({ status: z.literal('ok') }).openapi('Liveness');
const ReadySchema = z
  .object({
    status: z.literal('ready'),
    checks: z.object({ database: z.enum(['up', 'down']) }),
  })
  .openapi('Readiness');

export function registerHealthDocs(registry: OpenAPIRegistry) {
  registry.registerPath({
    method: 'get',
    path: '/health/live',
    tags: ['Health'],
    summary: 'Liveness probe',
    description: 'Returns 200 while the process can serve HTTP. Performs no dependency checks.',
    responses: {
      200: { description: 'Alive', content: { 'application/json': { schema: dataEnvelope(LiveSchema) } } },
    },
  });
  registry.registerPath({
    method: 'get',
    path: '/health/ready',
    tags: ['Health'],
    summary: 'Readiness probe',
    description:
      'Returns 200 when essential dependencies (MongoDB) respond; 503 otherwise or while shutting down.',
    responses: {
      200: { description: 'Ready', content: { 'application/json': { schema: dataEnvelope(ReadySchema) } } },
      503: errorResponse('Not ready. `details.checks` lists dependency status only.'),
    },
  });
}
