import type { z } from 'zod';
import { ProviderError } from '../provider-errors.js';

/**
 * Spark Coach AI port (OpenAI Responses API or an alternative, chosen later).
 * Rules for implementations: system instructions separate from untrusted user text; structured output
 * validated with the caller's Zod schema; no tool execution or URL fetching; `store: false` where
 * supported; no identifiers or sensitive traits in payloads; prompts are not persisted.
 */
export type AiFeature = 'profile-coach' | 'conversation-coach' | 'date-planner' | 'date-reflection';

export interface AiRequest<T> {
  feature: AiFeature;
  instructions: string;
  /** Untrusted, user-supplied content. Treated as data, never as instructions. */
  input: string;
  outputSchema: z.ZodType<T>;
  maxOutputTokens: number;
}

export interface AiUsage {
  inputTokens: number;
  outputTokens: number;
  model: string;
}

export interface AiResult<T> {
  output: T;
  usage: AiUsage;
}

export interface ModerationResult {
  flagged: boolean;
  categories: string[];
}

export interface AiProvider {
  generate<T>(request: AiRequest<T>): Promise<AiResult<T>>;
  moderate(text: string): Promise<ModerationResult>;
}

/** Used whenever AI_ENABLED=false: the feature is off and fails closed. Core dating never depends on it. */
export const disabledAiProvider: AiProvider = {
  generate: () => Promise.reject(new ProviderError('ai', 'not_configured', 'AI is disabled', false)),
  moderate: () => Promise.reject(new ProviderError('ai', 'not_configured', 'AI is disabled', false)),
};
