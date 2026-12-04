import { createHash } from 'node:crypto';
import { trusted } from 'mongoose';
import type { Models } from '../../database/models.js';
import { isDuplicateKey } from '../../jobs/outbox.js';
import type { Clock } from '../../lib/clock.js';
import { AppError, ErrorCode } from '../../lib/errors.js';
import type { Entitlement, SubscriptionsService } from '../subscriptions/subscriptions.service.js';
import type { CurrentUser } from '../users/users.service.js';
import { capabilitiesFor, PLAN_LIMITS, PLAN_VERSION, windowsFor, type UsageWindow } from './plans.js';
import type { UsageFeature } from './usage.model.js';

export interface Reservation {
  operationId: unknown;
  userId: string;
  feature: UsageFeature;
  periods: string[];
  entitlement: Entitlement;
}

export type ReserveResult =
  { kind: 'reserved'; reservation: Reservation } | { kind: 'replay'; result: unknown };

interface OperationLean {
  _id: unknown;
  requestHash: string;
  status: 'reserved' | 'committed' | 'released';
  periods: string[];
  leaseUntil: Date;
  result?: unknown;
}

export function hashRequest(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex');
}

/**
 * Quotas for likes, undo and Spark Coach. Every consuming request reserves before the work, then
 * commits on success or releases on failure, so concurrent requests cannot overrun a limit and a
 * retried request with the same Idempotency-Key is never charged twice. The plan is re-checked at
 * reservation time, so a downgrade race cannot grant new premium use.
 */
export function createUsageService(deps: {
  models: Models;
  subscriptions: SubscriptionsService;
  clock: Clock;
  options?: { leaseMs?: number; replayRetentionMs?: number };
}) {
  const { models, subscriptions, clock } = deps;
  const leaseMs = deps.options?.leaseMs ?? 90_000;
  const replayRetentionMs = deps.options?.replayRetentionMs ?? 24 * 60 * 60_000;

  function windowsForUser(entitlement: Entitlement, feature: UsageFeature, now: Date): UsageWindow[] {
    return windowsFor(PLAN_LIMITS[entitlement.plan][feature], now);
  }

  async function ensureCounter(userId: string, feature: UsageFeature, window: UsageWindow) {
    try {
      await models.UsageCounter.updateOne(
        { userId, feature, period: window.period },
        { $setOnInsert: { used: 0, reserved: 0, resetAt: window.resetAt } },
        { upsert: true },
      );
    } catch (error) {
      if (!isDuplicateKey(error)) throw error; // a concurrent request created it first
    }
  }

  /** Atomically take one unit if `used + reserved < limit`. */
  async function take(userId: string, feature: UsageFeature, window: UsageWindow): Promise<boolean> {
    await ensureCounter(userId, feature, window);
    const result = await models.UsageCounter.updateOne(
      {
        userId,
        feature,
        period: window.period,
        $expr: trusted({ $lt: [{ $add: ['$used', '$reserved'] }, window.limit] }),
      },
      { $inc: { reserved: 1 } },
    );
    return result.modifiedCount === 1;
  }

  async function giveBack(userId: string, feature: UsageFeature, periods: string[]) {
    for (const period of periods) {
      await models.UsageCounter.updateOne(
        { userId, feature, period, reserved: trusted({ $gt: 0 }) },
        { $inc: { reserved: -1 } },
      );
    }
  }

  function quotaError(
    entitlement: Entitlement,
    feature: UsageFeature,
    window: UsageWindow,
    now: Date,
  ): AppError {
    if (entitlement.state === 'unknown') {
      // Free allowance is used up and we cannot confirm Plus: do not show a misleading paywall.
      return new AppError(
        503,
        ErrorCode.PREMIUM_STATE_UNAVAILABLE,
        'We could not confirm your plan right now. Please try again shortly.',
        {
          retryAfter: 30,
        },
      );
    }
    const retryAfter = Math.max(1, Math.ceil((window.resetAt.getTime() - now.getTime()) / 1000));
    return new AppError(429, ErrorCode.QUOTA_EXCEEDED, 'You have reached your limit for now.', {
      retryAfter,
      details: { feature, window: window.kind, limit: window.limit, resetAt: window.resetAt.toISOString() },
    });
  }

  async function release(reservation: Pick<Reservation, 'operationId' | 'userId' | 'feature' | 'periods'>) {
    const session = await models.UsageOperation.db.startSession();
    try {
      await session.withTransaction(async () => {
        const updated = await models.UsageOperation.updateOne(
          { _id: reservation.operationId, status: 'reserved' },
          { $set: { status: 'released' } },
          { session },
        );
        if (updated.modifiedCount !== 1) return; // already committed or released
        for (const period of reservation.periods) {
          await models.UsageCounter.updateOne(
            {
              userId: reservation.userId,
              feature: reservation.feature,
              period,
              reserved: trusted({ $gt: 0 }),
            },
            { $inc: { reserved: -1 } },
            { session },
          );
        }
      });
    } finally {
      await session.endSession();
    }
  }

  const service = {
    async reserve(input: {
      user: CurrentUser;
      feature: UsageFeature;
      idempotencyKey: string;
      requestHash: string;
      entitlement?: Entitlement;
    }): Promise<ReserveResult> {
      const { user, feature, idempotencyKey, requestHash } = input;
      const now = clock.now();
      const filter = { userId: user.id, feature, idempotencyKey };

      const existing = await models.UsageOperation.findOne(filter).lean<OperationLean>();
      if (existing) {
        if (existing.requestHash !== requestHash) {
          throw new AppError(
            422,
            ErrorCode.IDEMPOTENCY_KEY_REUSED,
            'This Idempotency-Key was already used for a different request.',
          );
        }
        if (existing.status === 'committed') return { kind: 'replay', result: existing.result ?? null };
        if (existing.status === 'reserved') {
          if (existing.leaseUntil > now) {
            throw new AppError(
              409,
              ErrorCode.REQUEST_IN_PROGRESS,
              'This request is already being processed.',
              { retryAfter: 5 },
            );
          }
          await release({ operationId: existing._id, userId: user.id, feature, periods: existing.periods });
        }
      }

      // Re-check the plan now, at reservation time.
      const entitlement = input.entitlement ?? (await subscriptions.getEntitlement(user));
      const windows = windowsForUser(entitlement, feature, now);
      const blocked = windows.find((window) => window.limit === 0);
      if (blocked) {
        if (entitlement.state === 'unknown') throw quotaError(entitlement, feature, blocked, now);
        throw new AppError(403, ErrorCode.PLUS_REQUIRED, 'This is a Blinger Plus feature.', {
          details: { feature },
        });
      }

      const taken: string[] = [];
      for (const window of windows) {
        if (!(await take(user.id, feature, window))) {
          await giveBack(user.id, feature, taken);
          throw quotaError(entitlement, feature, window, now);
        }
        taken.push(window.period);
      }

      const leaseUntil = new Date(now.getTime() + leaseMs);
      const expiresAt = new Date(now.getTime() + replayRetentionMs);
      try {
        let operationId: unknown;
        if (existing) {
          const updated = await models.UsageOperation.findOneAndUpdate(
            { _id: existing._id, status: trusted({ $in: ['released', 'reserved'] }) },
            { $set: { status: 'reserved', periods: taken, leaseUntil, expiresAt }, $unset: { result: 1 } },
            { returnDocument: 'after' },
          ).lean<OperationLean>();
          if (!updated)
            throw new AppError(
              409,
              ErrorCode.REQUEST_IN_PROGRESS,
              'This request is already being processed.',
            );
          operationId = updated._id;
        } else {
          const [created] = await models.UsageOperation.create([
            { ...filter, requestHash, status: 'reserved', periods: taken, leaseUntil, expiresAt },
          ]);
          operationId = created?._id;
        }
        return {
          kind: 'reserved',
          reservation: { operationId, userId: user.id, feature, periods: taken, entitlement },
        };
      } catch (error) {
        await giveBack(user.id, feature, taken);
        if (isDuplicateKey(error)) {
          throw new AppError(409, ErrorCode.REQUEST_IN_PROGRESS, 'This request is already being processed.', {
            retryAfter: 5,
          });
        }
        throw error;
      }
    },

    /** Count the reserved unit as used and keep the result briefly for idempotent replay. */
    async commit(
      reservation: Reservation,
      outcome: {
        result?: unknown;
        tokenUsage?: { inputTokens: number; outputTokens: number; model: string };
      } = {},
    ): Promise<void> {
      const session = await models.UsageOperation.db.startSession();
      try {
        await session.withTransaction(async () => {
          const updated = await models.UsageOperation.updateOne(
            { _id: reservation.operationId, status: 'reserved' },
            { $set: { status: 'committed', result: outcome.result ?? null, tokenUsage: outcome.tokenUsage } },
            { session },
          );
          if (updated.modifiedCount !== 1) throw new Error('reservation is no longer held');
          for (const period of reservation.periods) {
            await models.UsageCounter.updateOne(
              { userId: reservation.userId, feature: reservation.feature, period },
              { $inc: { reserved: -1, used: 1 } },
              { session },
            );
          }
        });
      } finally {
        await session.endSession();
      }
    },

    release,

    /** Reserve and commit in one step, for actions with no external call (likes, undo). */
    async consume(input: {
      user: CurrentUser;
      feature: 'likes' | 'undo';
      idempotencyKey: string;
      requestHash: string;
    }) {
      const reserved = await service.reserve(input);
      if (reserved.kind === 'replay') return { replayed: true };
      await service.commit(reserved.reservation);
      return { replayed: false };
    },

    /** Release reservations whose lease expired (crash or timeout mid-request). */
    async recoverExpiredLeases(limit = 50): Promise<number> {
      const stuck = await models.UsageOperation.find({
        status: 'reserved',
        leaseUntil: trusted({ $lt: clock.now() }),
      })
        .limit(limit)
        .lean<(OperationLean & { userId: string; feature: UsageFeature })[]>();
      for (const op of stuck) {
        await release({ operationId: op._id, userId: op.userId, feature: op.feature, periods: op.periods });
      }
      return stuck.length;
    },

    /** GET /usage/me */
    async snapshot(user: CurrentUser) {
      const now = clock.now();
      const entitlement = await subscriptions.getEntitlement(user);
      const features: UsageFeature[] = ['likes', 'undo', 'ai'];
      const counters = await models.UsageCounter.find({ userId: user.id }).lean<
        { feature: UsageFeature; period: string; used: number; reserved: number }[]
      >();

      const quotas: Record<
        string,
        Record<string, { limit: number; used: number; remaining: number; resetAt: string }>
      > = {};
      for (const feature of features) {
        const entry: Record<string, { limit: number; used: number; remaining: number; resetAt: string }> = {};
        for (const window of windowsForUser(entitlement, feature, now)) {
          const counter = counters.find((c) => c.feature === feature && c.period === window.period);
          const used = counter?.used ?? 0;
          const inFlight = counter?.reserved ?? 0;
          entry[window.kind] = {
            limit: window.limit,
            used,
            remaining: Math.max(0, window.limit - used - inFlight),
            resetAt: window.resetAt.toISOString(),
          };
        }
        quotas[feature === 'ai' ? 'sparkCoach' : feature] = entry;
      }

      return {
        planVersion: PLAN_VERSION,
        plan: entitlement.plan,
        premiumState: entitlement.state,
        passesMetered: false,
        quotas,
        capabilities: capabilitiesFor(entitlement.plan),
      };
    },
  };
  return service;
}

export type UsageService = ReturnType<typeof createUsageService>;
