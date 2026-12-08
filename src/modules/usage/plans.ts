import type { SparkCoachAvailability } from '../ai/ai-regions.js';
/**
 * Plan limits (AGENTS.md §9 and §11, proposed UK launch). Server-side, versioned and shared across devices.
 * Windows are UTC calendar days and months. Passes are never metered. Change PLAN_VERSION with any edit.
 */
export const PLAN_VERSION = '2026-12-04.1';

export type Plan = 'free' | 'plus';

export interface WindowLimits {
  daily?: number;
  monthly?: number;
}

export const PLAN_LIMITS: Record<Plan, { likes: WindowLimits; undo: WindowLimits; ai: WindowLimits }> = {
  free: { likes: { daily: 25 }, undo: { daily: 0 }, ai: { monthly: 3 } },
  plus: { likes: { daily: 75 }, undo: { daily: 5 }, ai: { monthly: 40, daily: 8 } },
};

/** Convenience features Plus adds. Safety, chat, matching and privacy are never gated. */
export function capabilitiesFor(plan: Plan) {
  const plus = plan === 'plus';
  return {
    incomingLikesList: plus,
    undoLastPass: plus,
    expandedCuratedQueue: plus,
    aiDatePlanner: plus,
    sparkCoach: true,
  };
}

export type Capabilities = ReturnType<typeof capabilitiesFor>;

/**
 * Plan 18: where Spark Coach can't be answered, neither Coach nor the AI date planner is offered (so Plus is
 * sold without them), and `availability` says why.
 */
export function withRegion<T extends { capabilities: Capabilities }>(
  view: T,
  availability: SparkCoachAvailability,
): T & { availability: { sparkCoach: SparkCoachAvailability } } {
  const capabilities =
    availability === 'available'
      ? view.capabilities
      : { ...view.capabilities, sparkCoach: false, aiDatePlanner: false };
  return { ...view, capabilities, availability: { sparkCoach: availability } };
}

/**
 * Both plans' limits and capabilities, in the same names as GET /usage/me, so the app can show what
 * Plus adds without hard-coding numbers. Derived from PLAN_LIMITS: one source of truth.
 */
export function planCatalog() {
  const entry = (plan: Plan) => ({
    limits: {
      likes: PLAN_LIMITS[plan].likes,
      undo: PLAN_LIMITS[plan].undo,
      sparkCoach: PLAN_LIMITS[plan].ai,
    },
    capabilities: capabilitiesFor(plan),
  });
  return { planVersion: PLAN_VERSION, free: entry('free'), plus: entry('plus') };
}

export interface UsageWindow {
  kind: 'daily' | 'monthly';
  period: string;
  limit: number;
  resetAt: Date;
}

export function windowsFor(limits: WindowLimits, now: Date): UsageWindow[] {
  const y = now.getUTCFullYear();
  const m = now.getUTCMonth();
  const d = now.getUTCDate();
  const pad = (n: number) => String(n).padStart(2, '0');
  const windows: UsageWindow[] = [];
  // Monthly first: it is the scarcer allowance, so a refusal there never touches the daily counter.
  if (limits.monthly !== undefined) {
    windows.push({
      kind: 'monthly',
      period: `month:${y}-${pad(m + 1)}`,
      limit: limits.monthly,
      resetAt: new Date(Date.UTC(y, m + 1, 1)),
    });
  }
  if (limits.daily !== undefined) {
    windows.push({
      kind: 'daily',
      period: `day:${y}-${pad(m + 1)}-${pad(d)}`,
      limit: limits.daily,
      resetAt: new Date(Date.UTC(y, m, d + 1)),
    });
  }
  return windows;
}
