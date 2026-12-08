import OpenAI, { APIConnectionError, APIError } from 'openai';
import { z } from 'zod';
import { ProviderError } from '../provider-errors.js';
import type { AiProvider, AiRequest, AiResult, ModerationResult } from './ai.provider.js';

/** OpenAI's moderation model; the endpoint is free and keeps no data. */
export const MODERATION_MODEL = 'omni-moderation-latest';

/** Keywords OpenAI's strict structured outputs don't accept. Zod checks them after the call instead. */
const UNSUPPORTED_KEYWORDS = new Set(['$schema', 'minLength', 'maxLength', 'default']);

/**
 * A strict JSON schema for OpenAI from a Zod output schema: every object closed and every property
 * required (strict mode needs both), unsupported keywords removed. The Zod schema stays the authority.
 */
export function strictJsonSchema(schema: z.ZodType): Record<string, unknown> {
  const tidy = (node: unknown): unknown => {
    if (Array.isArray(node)) return node.map(tidy);
    if (!node || typeof node !== 'object') return node;
    const out: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(node as Record<string, unknown>)) {
      if (!UNSUPPORTED_KEYWORDS.has(key)) out[key] = tidy(value);
    }
    if (out.type === 'object' && out.properties && typeof out.properties === 'object') {
      out.additionalProperties = false;
      out.required = Object.keys(out.properties);
    }
    return out;
  };
  return tidy(z.toJSONSchema(schema, { io: 'output' })) as Record<string, unknown>;
}

/** Maps SDK errors to generic provider errors: never the response body, the key or the member's text. */
function providerError(error: unknown): ProviderError {
  if (error instanceof ProviderError) return error;
  if (error instanceof APIConnectionError)
    return new ProviderError('ai', 'unavailable', 'AI provider unreachable');
  if (error instanceof APIError) {
    const status: number = typeof error.status === 'number' ? error.status : 0;
    // No credit on the OpenAI account: permanent until someone tops up, so say so and don't retry.
    if (error.code === 'insufficient_quota') {
      return new ProviderError('ai', 'rejected', 'AI account has no credit (insufficient_quota)', false);
    }
    if (status === 429 || status >= 500) {
      return new ProviderError('ai', 'unavailable', `AI provider unavailable (${status})`);
    }
    return new ProviderError('ai', 'rejected', `AI provider refused the request (${status})`, false);
  }
  return new ProviderError('ai', 'unavailable', 'AI provider failed');
}

/**
 * Spark Coach on the OpenAI Responses API. Instructions and the member's text travel separately,
 * `store: false`, strict JSON output validated again with Zod, no tools, no conversation state.
 * One SDK retry on 429/5xx/network errors; 4xx errors are never retried.
 */
export function createOpenAiProvider(options: {
  apiKey: string;
  model: string;
  timeoutMs?: number;
  /** Tests only: a fake fetch, so no request leaves the machine. */
  fetch?: typeof fetch;
}): AiProvider {
  const client = new OpenAI({
    apiKey: options.apiKey,
    maxRetries: options.fetch ? 0 : 1,
    timeout: options.timeoutMs ?? 25_000,
    ...(options.fetch ? { fetch: options.fetch } : {}),
  });

  return {
    async generate<T>(request: AiRequest<T>): Promise<AiResult<T>> {
      let response;
      try {
        response = await client.responses.create({
          model: options.model,
          instructions: request.instructions,
          input: [{ role: 'user', content: request.input }],
          store: false,
          max_output_tokens: request.maxOutputTokens,
          text: {
            format: {
              type: 'json_schema',
              name: request.feature.replace(/-/g, '_'),
              strict: true,
              schema: strictJsonSchema(request.outputSchema),
            },
          },
        });
      } catch (error) {
        throw providerError(error);
      }

      if (response.status !== 'completed') {
        throw new ProviderError(
          'ai',
          'invalid_response',
          `AI response ${response.status ?? 'unknown'}`,
          false,
        );
      }
      let raw: unknown;
      try {
        raw = JSON.parse(response.output_text);
      } catch {
        throw new ProviderError('ai', 'invalid_response', 'AI output was not JSON', false);
      }
      const parsed = request.outputSchema.safeParse(raw);
      if (!parsed.success)
        throw new ProviderError('ai', 'invalid_response', 'AI output failed validation', false);

      return {
        output: parsed.data,
        usage: {
          inputTokens: response.usage?.input_tokens ?? 0,
          outputTokens: response.usage?.output_tokens ?? 0,
          model: response.model,
        },
      };
    },

    async moderate(text: string): Promise<ModerationResult> {
      try {
        const result = await client.moderations.create({ model: MODERATION_MODEL, input: text });
        const categories = new Set<string>();
        let flagged = false;
        for (const item of result.results) {
          flagged ||= item.flagged;
          for (const [name, hit] of Object.entries(item.categories)) if (hit) categories.add(name);
        }
        return { flagged, categories: [...categories] };
      } catch (error) {
        throw providerError(error);
      }
    },
  };
}
