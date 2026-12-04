import { describe, expect, it } from 'vitest';
import { capabilitiesFor, PLAN_LIMITS, windowsFor } from '../../src/modules/usage/plans.js';
import { safeEqual, webhookBodySchema } from '../../src/modules/webhooks/revenuecat-webhook.service.js';

describe('plan windows (UTC)', () => {
  it('computes daily and monthly windows with UTC resets', () => {
    const windows = windowsFor(PLAN_LIMITS.plus.ai, new Date('2026-12-31T23:30:00Z'));
    expect(windows).toEqual([
      { kind: 'monthly', period: 'month:2026-12', limit: 40, resetAt: new Date('2027-01-01T00:00:00Z') },
      { kind: 'daily', period: 'day:2026-12-31', limit: 8, resetAt: new Date('2027-01-01T00:00:00Z') },
    ]);
  });

  it('handles leap days', () => {
    const [daily] = windowsFor(PLAN_LIMITS.free.likes, new Date('2028-02-29T10:00:00Z'));
    expect(daily).toMatchObject({ period: 'day:2028-02-29', resetAt: new Date('2028-03-01T00:00:00Z') });
  });

  it('matches the AGENTS.md proposal and never gates safety', () => {
    expect(PLAN_LIMITS.free).toEqual({ likes: { daily: 25 }, undo: { daily: 0 }, ai: { monthly: 3 } });
    expect(PLAN_LIMITS.plus).toEqual({
      likes: { daily: 75 },
      undo: { daily: 5 },
      ai: { monthly: 40, daily: 8 },
    });
    expect(capabilitiesFor('free')).toMatchObject({
      sparkCoach: true,
      incomingLikesList: false,
      undoLastPass: false,
    });
    expect(capabilitiesFor('plus')).toMatchObject({
      incomingLikesList: true,
      undoLastPass: true,
      aiDatePlanner: true,
    });
  });
});

describe('webhook helpers', () => {
  it('compares secrets safely, including unequal lengths', () => {
    expect(safeEqual('Bearer abc', 'Bearer abc')).toBe(true);
    expect(safeEqual('Bearer abd', 'Bearer abc')).toBe(false);
    expect(safeEqual('Bearer', 'Bearer abc')).toBe(false);
    expect(safeEqual('', 'Bearer abc')).toBe(false);
  });

  it('accepts unknown additive fields but requires id and type', () => {
    const ok = webhookBodySchema.safeParse({
      api_version: '1.0',
      event: { id: 'e1', type: 'RENEWAL', brand_new: { x: 1 } },
    });
    expect(ok.success).toBe(true);
    expect(webhookBodySchema.safeParse({ event: { type: 'RENEWAL' } }).success).toBe(false);
  });
});
