import { notConfigured } from '../provider-errors.js';

/**
 * RevenueCat port. Single owner of RevenueCat access: nothing else in the codebase calls RevenueCat.
 * RevenueCat is billing truth; the API is the authority for premium actions. Client-reported purchase
 * state is never trusted. Identifiers are the opaque random billing UUID, never email or user ID.
 */
export const PLUS_ENTITLEMENT_ID = 'blinger_plus';

export type RevenueCatEnvironment = 'sandbox' | 'production';

export interface EntitlementSnapshot {
  entitlementId: string;
  productId: string;
  store: 'app_store' | 'play_store' | 'stripe' | 'promotional' | 'unknown';
  expiresAt: Date | null;
  /** null when the provider does not say (unknown is distinct from false). */
  willRenew: boolean | null;
  isSandbox: boolean;
  billingIssueDetectedAt: Date | null;
  gracePeriodExpiresAt: Date | null;
}

export interface SubscriberSnapshot {
  billingId: string;
  environment: RevenueCatEnvironment;
  /** Entitlements the provider reports as currently active. */
  activeEntitlements: EntitlementSnapshot[];
  fetchedAt: Date;
}

export interface RevenueCatProvider {
  /** Fetch the authoritative current snapshot. Throws ProviderError on timeout/5xx/429 (retryable). */
  getSubscriber(billingId: string): Promise<SubscriberSnapshot>;
}

export const disabledRevenueCatProvider: RevenueCatProvider = {
  getSubscriber: () => Promise.reject(notConfigured('revenuecat')),
};
