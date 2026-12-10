import { notConfigured } from '../provider-errors.js';

/**
 * RevenueCat port. Single owner of RevenueCat access: nothing else in the codebase calls RevenueCat.
 * RevenueCat is billing truth; the API is the authority for premium actions. Client-reported purchase
 * state is never trusted. The customer ID is the opaque random billing UUID, never email or user ID.
 *
 * Modelled on REST API v2 (`/v2/projects/{project_id}/customers/{customer_id}/subscriptions`), which,
 * unlike v1 `GET /subscribers`, does not create customers for unknown IDs.
 */
export const PLUS_ENTITLEMENT_ID = 'blinger_plus';

export type RevenueCatEnvironment = 'sandbox' | 'production';

export type SubscriptionStatus =
  | 'trialing'
  | 'active'
  | 'expired'
  | 'in_grace_period'
  | 'in_billing_retry'
  | 'paused'
  | 'unknown'
  | 'incomplete';

export interface SubscriptionItem {
  /** Entitlement lookup keys this subscription unlocks, e.g. ['blinger_plus']. */
  entitlementKeys: string[];
  productId: string | null;
  store: string;
  status: SubscriptionStatus;
  /** Provider's own access decision for the current moment. */
  givesAccess: boolean;
  /** null when not reported (unknown is distinct from false). */
  willRenew: boolean | null;
  currentPeriodEndsAt: Date | null;
  environment: RevenueCatEnvironment;
}

export interface SubscriberSnapshot {
  billingId: string;
  environment: RevenueCatEnvironment;
  /** Empty when the customer does not exist in RevenueCat (never subscribed). */
  subscriptions: SubscriptionItem[];
  fetchedAt: Date;
}

export interface RevenueCatProvider {
  /** Fetch the authoritative current snapshot. Throws ProviderError on timeout/5xx/429 (retryable). */
  getSubscriber(billingId: string, environment?: RevenueCatEnvironment): Promise<SubscriberSnapshot>;
}

export const disabledRevenueCatProvider: RevenueCatProvider = {
  getSubscriber: () => Promise.reject(notConfigured('revenuecat')),
};
