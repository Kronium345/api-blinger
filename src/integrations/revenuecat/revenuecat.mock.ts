import type { Clock } from '../../lib/clock.js';
import { systemClock } from '../../lib/clock.js';
import { ProviderError } from '../provider-errors.js';
import type { RevenueCatEnvironment, RevenueCatProvider, SubscriberSnapshot } from './revenuecat.provider.js';

/**
 * FICTIONAL TEST FIXTURE. In-memory RevenueCat with scriptable outages. No network.
 * Unknown billing IDs return an empty snapshot (never subscribed).
 */
export function createMockRevenueCatProvider(
  environment: RevenueCatEnvironment = 'sandbox',
  clock: Clock = systemClock,
) {
  const subscribers = new Map<string, Omit<SubscriberSnapshot, 'fetchedAt' | 'environment'>>();
  let outage = false;

  const provider: RevenueCatProvider & {
    setSubscriber(snapshot: Omit<SubscriberSnapshot, 'fetchedAt' | 'environment'>): void;
    setOutage(down: boolean): void;
  } = {
    getSubscriber(billingId) {
      if (outage)
        return Promise.reject(new ProviderError('revenuecat', 'unavailable', 'RevenueCat unavailable'));
      const known = subscribers.get(billingId);
      return Promise.resolve({
        billingId,
        environment,
        activeEntitlements: known?.activeEntitlements ?? [],
        fetchedAt: clock.now(),
      });
    },
    setSubscriber(snapshot) {
      subscribers.set(snapshot.billingId, snapshot);
    },
    setOutage(down) {
      outage = down;
    },
  };
  return provider;
}
