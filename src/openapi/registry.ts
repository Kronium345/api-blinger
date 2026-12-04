import { extendZodWithOpenApi, OpenAPIRegistry, OpenApiGeneratorV31 } from '@asteasolutions/zod-to-openapi';
import { z } from 'zod';

extendZodWithOpenApi(z);

export { z };

export const ErrorResponseSchema = z
  .object({
    error: z.object({
      code: z.string().openapi({ example: 'NOT_FOUND' }),
      message: z.string().openapi({ example: 'The requested resource was not found.' }),
      details: z.unknown().optional(),
      requestId: z.string().openapi({ example: '6f1c0f6e-3c1d-4f43-9b6c-2f0f2d8f0a11' }),
    }),
  })
  .openapi('ErrorResponse');

export const errorResponse = (description: string) => ({
  description,
  content: { 'application/json': { schema: ErrorResponseSchema } },
});

/** Wraps a payload schema in the success envelope `{ data, meta? }`. */
export const dataEnvelope = <T extends z.ZodType>(schema: T) =>
  z.object({ data: schema, meta: z.record(z.string(), z.unknown()).optional() });

export type DocsRegistrar = (registry: OpenAPIRegistry) => void;

export function buildOpenApiDocument(registrars: DocsRegistrar[], serverUrl?: string) {
  const registry = new OpenAPIRegistry();
  registry.register('ErrorResponse', ErrorResponseSchema);
  registry.registerComponent('securitySchemes', 'bearerAuth', {
    type: 'http',
    scheme: 'bearer',
    bearerFormat: 'JWT',
    description: 'Access token from POST /api/v1/auth/{provider} or /auth/refresh.',
  });
  for (const register of registrars) register(registry);

  return new OpenApiGeneratorV31(registry.definitions).generateDocument({
    openapi: '3.1.0',
    info: {
      title: 'Blinger API',
      version: '0.1.0',
      description:
        'api-blinger REST API. Success responses use `{ data, meta? }`; errors use ' +
        '`{ error: { code, message, details?, requestId } }`. Timestamps are UTC ISO-8601; IDs are opaque strings; ' +
        'lists use cursor pagination (max 50). Every response carries `X-Request-Id`. ' +
        'Rate-limited responses return 429 with `Retry-After`.',
    },
    servers: [{ url: serverUrl ?? '/', description: serverUrl ? 'Configured public URL' : 'Same origin' }],
    tags: [
      { name: 'Health', description: 'Liveness and readiness probes (unversioned).' },
      { name: 'Meta', description: 'API metadata.' },
      { name: 'Auth', description: 'Sign in with Apple or Google; refresh and end sessions.' },
      { name: 'Account', description: "The signed-in member's own account." },
      { name: 'Profiles', description: 'Onboarding, your profile, agreements and consent.' },
      { name: 'Discovery', description: 'Discovery, likes, passes, matches and undo.' },
      { name: 'Safety', description: 'Block, unblock and report. Free for everyone.' },
      { name: 'Subscriptions', description: 'Blinger Plus state, verified server-side with RevenueCat.' },
      { name: 'Usage', description: 'Quotas and feature availability.' },
      { name: 'Spark Coach', description: 'Opt-in AI suggestions within monthly allowances.' },
      { name: 'Webhooks', description: 'Provider callbacks (not for app clients).' },
    ],
  });
}
