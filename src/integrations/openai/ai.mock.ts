import { ProviderError } from '../provider-errors.js';
import type { AiProvider, AiRequest, AiResult } from './ai.provider.js';

/** FICTIONAL default outputs so the mock works end-to-end in development. */
const DEFAULT_SCRIPTS: Partial<Record<AiRequest<unknown>['feature'], unknown>> = {
  'profile-coach': {
    options: [
      {
        text: '[Mock] Weekend hiker, weekday bookworm. Looking for someone to share trail snacks with.',
        explanation: 'Leads with your interests.',
      },
      {
        text: '[Mock] I like long walks that end somewhere with good coffee. Tell me your favourite route.',
        explanation: 'Ends with an easy opener.',
      },
    ],
  },
  'conversation-coach': {
    suggestions: [
      '[Mock] You mentioned hiking. Which trail would you recommend to a beginner?',
      '[Mock] What book are you reading at the moment?',
    ],
  },
  'date-planner': {
    ideas: [
      {
        title: '[Mock] Coffee and a park walk',
        description: 'A relaxed, public first meeting.',
        estimatedCostPerPerson: 'Estimate: about £5',
      },
      {
        title: '[Mock] Museum visit',
        description: 'Plenty to talk about, step-free access at many museums.',
        estimatedCostPerPerson: 'Estimate: often free',
      },
    ],
  },
};

/**
 * FICTIONAL TEST FIXTURE. Deterministic AI provider: returns a scripted response per feature,
 * validated with the request's schema exactly like a real adapter. No network, no spend.
 */
export function createMockAiProvider(
  scripted: Partial<Record<AiRequest<unknown>['feature'], unknown>> = DEFAULT_SCRIPTS,
) {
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
      // Fictional rules for tests only: marker words trigger a flag.
      if (text.includes('[[self-harm]]'))
        return Promise.resolve({ flagged: true, categories: ['self-harm/intent'] });
      const flagged = text.includes('[[flag]]');
      return Promise.resolve({ flagged, categories: flagged ? ['test'] : [] });
    },
  };
  return provider;
}
