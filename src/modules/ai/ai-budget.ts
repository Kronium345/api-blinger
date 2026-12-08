import { trusted } from 'mongoose';
import type { Models } from '../../database/models.js';
import type { AiUsage } from '../../integrations/openai/ai.provider.js';

/** US dollars per million tokens. */
export interface AiPrices {
  inputPerM: number;
  outputPerM: number;
}

/** The month a spend belongs to: `YYYY-MM` in UTC. */
export function spendMonth(now: Date): string {
  return now.toISOString().slice(0, 7);
}

/** Seconds until the next calendar month starts (UTC), at least 1. */
export function secondsToNextMonth(now: Date): number {
  const next = Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1);
  return Math.max(1, Math.ceil((next - now.getTime()) / 1000));
}

/** A call's cost in millionths of a US dollar, rounded up so the budget is never under-counted. */
export function costMicros(usage: Pick<AiUsage, 'inputTokens' | 'outputTokens'>, prices: AiPrices): number {
  // tokens × (dollars per million tokens) = millionths of a dollar.
  return Math.ceil(usage.inputTokens * prices.inputPerM + usage.outputTokens * prices.outputPerM);
}

/** Monthly spend in the `ai_spend` collection. Updates are atomic `$inc`s. */
export function createAiSpendStore(model: Models['AiSpend']) {
  return {
    async spentMicros(month: string): Promise<number> {
      const doc = await model.findById(month, { costMicros: 1 }).lean<{ costMicros: number } | null>();
      return doc?.costMicros ?? 0;
    },
    async add(month: string, micros: number): Promise<void> {
      await model.updateOne({ _id: month }, { $inc: { costMicros: micros, requests: 1 } }, { upsert: true });
    },
    /** True only the first time it's called for a month, so the pause warning logs once. */
    async firstPauseFor(month: string, at: Date): Promise<boolean> {
      const res = await model.updateOne(
        { _id: month, pauseLoggedAt: trusted({ $exists: false }) },
        { $set: { pauseLoggedAt: at } },
      );
      return res.modifiedCount === 1;
    },
  };
}

export type AiSpendStore = ReturnType<typeof createAiSpendStore>;
