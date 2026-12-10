import { trusted } from 'mongoose';
import type { Models } from '../../database/models.js';
import { isDuplicateKey } from '../../jobs/outbox.js';
import { ProviderError } from '../../integrations/provider-errors.js';
import {
  PLUS_ENTITLEMENT_ID,
  type RevenueCatEnvironment,
  type RevenueCatProvider,
  type SubscriptionItem,
} from '../../integrations/revenuecat/revenuecat.provider.js';
import type { Clock } from '../../lib/clock.js';
import { AppError, ErrorCode } from '../../lib/errors.js';
import type { Logger } from '../../lib/logger.js';
import { withTimeout } from '../../lib/with-timeout.js';
import { normaliseEmail } from '../auth/email-sign-in.js';
import { capabilitiesFor, planCatalog, type Plan } from '../usage/plans.js';
import type { CurrentUser } from '../users/users.service.js';

export type PremiumState =
  'never_subscribed' | 'active' | 'grace_period' | 'billing_issue' | 'expired' | 'unknown';

export interface Entitlement {
  plan: Plan;
  state: PremiumState;
  activeEntitlements: string[];
  expiresAt: Date | null;
  willRenew: boolean | null;
  lastVerifiedAt: Date | null;
  /** True when serving a previously verified snapshot because RevenueCat is unreachable. */
  stale: boolean;
}

export interface SubscriptionsOptions {
  /** A verified snapshot younger than this is used without calling RevenueCat. */
  freshForMs?: number;
  /** During an outage, previously verified *unexpired* Plus access is honoured for at most this long. */
  outageGraceMs?: number;
  providerTimeoutMs?: number;
}

export type StoredItem = Omit<SubscriptionItem, 'environment'>;

/** Stores whose sandbox purchases a listed tester may use (RevenueCat's `store` values). */
const SANDBOX_STORES = new Set(['app_store', 'play_store']);

/**
 * Entitlement authority. RevenueCat is billing truth; this service caches verified snapshots,
 * never extends access past a known expiry, and fails closed: when the premium state cannot be
 * determined, premium actions are refused while free functionality continues.
 */
export function createSubscriptionsService(deps: {
  models: Models;
  revenueCat: RevenueCatProvider;
  environment: RevenueCatEnvironment;
  /**
   * Members (by verified email) whose sandbox purchases also count while the server runs in production: the
   * App Review account and named testers. Sandbox purchases are free, so nobody else ever gets Plus from one.
   */
  sandboxTesterEmails?: string[];
  clock: Clock;
  logger: Logger;
  options?: SubscriptionsOptions;
}) {
  const { models, revenueCat, environment, clock } = deps;
  const sandboxTesters = new Set((deps.sandboxTesterEmails ?? []).map(normaliseEmail));
  const log = deps.logger.child({ component: 'subscriptions' });
  const freshForMs = deps.options?.freshForMs ?? 5 * 60_000;
  const outageGraceMs = deps.options?.outageGraceMs ?? 24 * 60 * 60_000;
  const providerTimeoutMs = deps.options?.providerTimeoutMs ?? 8_000;

  function derive(items: StoredItem[], fetchedAt: Date | null, now: Date, stale = false): Entitlement {
    const plusItems = items.filter((item) => item.entitlementKeys.includes(PLUS_ENTITLEMENT_ID));
    const granting = plusItems.filter(
      (item) =>
        item.givesAccess &&
        (item.status === 'in_grace_period' ||
          item.currentPeriodEndsAt === null ||
          item.currentPeriodEndsAt > now),
    );
    if (granting.length > 0) {
      const latest = granting.reduce((a, b) =>
        (a.currentPeriodEndsAt?.getTime() ?? Infinity) >= (b.currentPeriodEndsAt?.getTime() ?? Infinity)
          ? a
          : b,
      );
      return {
        plan: 'plus',
        state: granting.some((item) => item.status === 'in_grace_period') ? 'grace_period' : 'active',
        activeEntitlements: [PLUS_ENTITLEMENT_ID],
        expiresAt: latest.currentPeriodEndsAt,
        willRenew: latest.willRenew,
        lastVerifiedAt: fetchedAt,
        stale,
      };
    }
    let state: PremiumState = 'never_subscribed';
    if (plusItems.some((item) => item.status === 'in_billing_retry')) state = 'billing_issue';
    else if (plusItems.length > 0) state = 'expired';
    return {
      plan: 'free',
      state,
      activeEntitlements: [],
      expiresAt: null,
      willRenew: null,
      lastVerifiedAt: fetchedAt,
      stale,
    };
  }

  /** Persist a snapshot unless a strictly newer one is stored (fencing on fetchedAt; ties go to the later write). */
  async function store(
    billingId: string,
    items: StoredItem[],
    fetchedAt: Date,
    source: 'read' | 'sync' | 'webhook',
  ) {
    try {
      await models.Subscription.updateOne(
        { billingId, environment, fetchedAt: trusted({ $lte: fetchedAt }) },
        { $set: { items, fetchedAt, source } },
        { upsert: true },
      );
    } catch (error) {
      // The filter missed because a newer snapshot exists; the upsert then collides. Keep the newer one.
      if (!isDuplicateKey(error)) throw error;
    }
  }

  /** In production, only listed testers' sandbox purchases count (looked up by billing ID, never trusted from the app). */
  async function acceptsSandbox(billingId: string): Promise<boolean> {
    if (environment !== 'production' || sandboxTesters.size === 0) return false;
    const user = await models.User.findOne({ billingId })
      .select('+verifiedEmail')
      .lean<{ verifiedEmail?: string | null }>();
    return Boolean(user?.verifiedEmail && sandboxTesters.has(normaliseEmail(user.verifiedEmail)));
  }

  async function refresh(billingId: string, source: 'read' | 'sync' | 'webhook'): Promise<Entitlement> {
    const lookup = (env: RevenueCatEnvironment) =>
      withTimeout(revenueCat.getSubscriber(billingId, env), providerTimeoutMs, 'revenuecat');
    const snapshot = await lookup(environment);
    const subscriptions = snapshot.subscriptions.filter((item) => item.environment === environment);
    if (await acceptsSandbox(billingId)) {
      const sandbox = await lookup('sandbox');
      // Only real store sandboxes (Apple, Google): never RevenueCat's Test Store or any other store.
      subscriptions.push(
        ...sandbox.subscriptions.filter(
          (item) => item.environment === 'sandbox' && SANDBOX_STORES.has(item.store),
        ),
      );
    }
    // Everyone else: never let sandbox grant production access.
    const items: StoredItem[] = subscriptions.map(({ environment: _env, ...rest }) => rest);
    await store(billingId, items, snapshot.fetchedAt, source);
    return derive(items, snapshot.fetchedAt, clock.now());
  }

  async function loadStored(billingId: string) {
    return models.Subscription.findOne({ billingId, environment }).lean<{
      items: StoredItem[];
      fetchedAt: Date;
    }>();
  }

  return {
    derive,
    refresh,

    /** Current entitlement for the user: cached if fresh, otherwise verified with RevenueCat. */
    async getEntitlement(user: CurrentUser): Promise<Entitlement> {
      const now = clock.now();
      const stored = await loadStored(user.billingId);
      if (stored && now.getTime() - stored.fetchedAt.getTime() < freshForMs) {
        return derive(stored.items, stored.fetchedAt, now);
      }
      try {
        return await refresh(user.billingId, 'read');
      } catch (error) {
        if (error instanceof ProviderError && error.kind === 'not_configured') {
          // Billing is not offered in this environment, so nobody can hold Plus. Fail-closed.
          return derive([], null, now);
        }
        log.warn(
          { errName: (error as Error).name, kind: error instanceof ProviderError ? error.kind : undefined },
          'RevenueCat lookup failed',
        );
        if (stored && now.getTime() - stored.fetchedAt.getTime() < outageGraceMs) {
          const cached = derive(stored.items, stored.fetchedAt, now, true);
          if (cached.plan === 'plus') return cached; // known, unexpired, previously verified access
        }
        return { ...derive([], stored?.fetchedAt ?? null, now, true), state: 'unknown' };
      }
    },

    /** POST /subscriptions/sync: always asks RevenueCat; 503 if it cannot answer. */
    async sync(user: CurrentUser): Promise<Entitlement> {
      try {
        return await refresh(user.billingId, 'sync');
      } catch (error) {
        if (error instanceof ProviderError && error.kind === 'not_configured')
          return derive([], null, clock.now());
        throw new AppError(
          503,
          ErrorCode.PREMIUM_STATE_UNAVAILABLE,
          'We could not confirm your subscription right now. Please try again shortly.',
          { retryAfter: 30 },
        );
      }
    },

    toView(entitlement: Entitlement) {
      return {
        plan: entitlement.plan,
        state: entitlement.state,
        activeEntitlements: entitlement.activeEntitlements,
        expiresAt: entitlement.expiresAt?.toISOString() ?? null,
        willRenew: entitlement.willRenew,
        lastVerifiedAt: entitlement.lastVerifiedAt?.toISOString() ?? null,
        stale: entitlement.stale,
        capabilities: capabilitiesFor(entitlement.plan),
        usageUrl: '/api/v1/usage/me',
        catalog: planCatalog(),
      };
    },
  };
}

export type SubscriptionsService = ReturnType<typeof createSubscriptionsService>;
