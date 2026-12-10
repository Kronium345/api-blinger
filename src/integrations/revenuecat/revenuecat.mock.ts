import type { Clock } from '../../lib/clock.js';
import { systemClock } from '../../lib/clock.js';
import { ProviderError } from '../provider-errors.js';
import type { RevenueCatEnvironment, RevenueCatProvider, SubscriptionItem } from './revenuecat.provider.js';
import { PLUS_ENTITLEMENT_ID } from './revenuecat.provider.js';

/**
 * FICTIONAL TEST FIXTURE. In-memory RevenueCat with scriptable outages. No network.
 * Unknown billing IDs return an empty snapshot (never subscribed).
 */
export function createMockRevenueCatProvider(
  environment: RevenueCatEnvironment = 'sandbox',
  clock: Clock = systemClock,
) {
  const subscribers = new Map<string, SubscriptionItem[]>();
  let outage = false;
  let calls = 0;

  const provider: RevenueCatProvider & {
    readonly calls: number;
    setSubscriptions(billingId: string, subscriptions: SubscriptionItem[]): void;
    setOutage(down: boolean): void;
  } = {
    get calls() {
      return calls;
    },
    getSubscriber(billingId, env = environment) {
      calls += 1;
      if (outage)
        return Promise.reject(new ProviderError('revenuecat', 'unavailable', 'RevenueCat unavailable'));
      return Promise.resolve({
        billingId,
        environment: env,
        subscriptions: (subscribers.get(billingId) ?? []).filter((item) => item.environment === env),
        fetchedAt: clock.now(),
      });
    },
    setSubscriptions(billingId, subscriptions) {
      subscribers.set(billingId, subscriptions);
    },
    setOutage(down) {
      outage = down;
    },
  };
  return provider;
}

/** Fictional active Plus subscription item for tests. */
export function fictionalPlusSubscription(
  overrides: Partial<SubscriptionItem> & { currentPeriodEndsAt: Date },
): SubscriptionItem {
  return {
    entitlementKeys: [PLUS_ENTITLEMENT_ID],
    productId: 'blinger_plus_monthly',
    store: 'app_store',
    status: 'active',
    givesAccess: true,
    willRenew: true,
    environment: 'sandbox',
    ...overrides,
  };
}
