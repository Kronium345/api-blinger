import { ProviderError } from '../provider-errors.js';
import type { AiProvider, AiRequest, AiResult } from './ai.provider.js';

/**
 * FICTIONAL TEST FIXTURE. Deterministic AI provider: returns a scripted response per feature,
 * validated with the request's schema exactly like a real adapter. No network, no spend.
 */
export function createMockAiProvider(scripted: Partial<Record<AiRequest<unknown>['feature'], unknown>> = {}) {
  let calls = 0;
  let failNext = false;

  const provider: AiProvider & { readonly calls: number; failNextCall(): void } = {
    get calls() {
      return calls;
    },
    failNextCall() {
      failNext = true;
    },
    generate<T>(request: AiRequest<T>): Promise<AiResult<T>> {
      calls += 1;
      if (failNext) {
        failNext = false;
        return Promise.reject(new ProviderError('ai', 'unavailable', 'Mock AI outage'));
      }
      const parsed = request.outputSchema.safeParse(scripted[request.feature]);
      if (!parsed.success) {
        return Promise.reject(
          new ProviderError('ai', 'invalid_response', 'AI output failed validation', false),
        );
      }
      return Promise.resolve({
        output: parsed.data,
        usage: { inputTokens: Math.ceil(request.input.length / 4), outputTokens: 50, model: 'mock-model' },
      });
    },
    moderate(text) {
      // Fictional rule for tests only: the marker word triggers a flag.
      const flagged = text.includes('[[flag]]');
      return Promise.resolve({ flagged, categories: flagged ? ['test'] : [] });
    },
  };
  return provider;
}
