import { z } from 'zod';
import type { Clock } from '../../lib/clock.js';
import { ProviderError } from '../provider-errors.js';
import type {
  RevenueCatEnvironment,
  RevenueCatProvider,
  SubscriberSnapshot,
  SubscriptionItem,
  SubscriptionStatus,
} from './revenuecat.provider.js';

/**
 * RevenueCat REST API v2 adapter. Reads a customer's subscriptions with the server-side secret key.
 * - Timeouts on every request, bounded retries with jitter for 429/5xx/network errors.
 * - Errors never include response bodies, URLs with IDs, or the key.
 * - Unknown customers (404) are "never subscribed"; nothing is created in RevenueCat.
 */
export interface RevenueCatHttpOptions {
  secretApiKey: string;
  projectId: string;
  environment: RevenueCatEnvironment;
  clock: Clock;
  baseUrl?: string;
  timeoutMs?: number;
  maxRetries?: number;
  maxPages?: number;
  fetchImpl?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
}

const statuses = [
  'trialing',
  'active',
  'expired',
  'in_grace_period',
  'in_billing_retry',
  'paused',
  'unknown',
  'incomplete',
] as const;

// Lenient parsing: additive unknown fields are allowed; only fields we rely on are validated.
const subscriptionSchema = z.object({
  product_id: z.string().nullish(),
  store: z.string().nullish(),
  status: z.string().nullish(),
  gives_access: z.boolean().nullish(),
  auto_renewal_status: z.string().nullish(),
  current_period_ends_at: z.number().nullish(),
  environment: z.string().nullish(),
  entitlements: z
    .object({
      items: z.array(z.object({ lookup_key: z.string().nullish(), id: z.string().nullish() })).default([]),
    })
    .nullish(),
});

const listSchema = z.object({
  items: z.array(z.unknown()).default([]),
  next_page: z.string().nullish(),
});

function toStatus(value: string | null | undefined): SubscriptionStatus {
  return (statuses as readonly string[]).includes(value ?? '') ? (value as SubscriptionStatus) : 'unknown';
}

function toWillRenew(value: string | null | undefined): boolean | null {
  switch (value) {
    case 'will_renew':
    case 'will_change_product':
    case 'has_already_renewed':
      return true;
    case 'will_not_renew':
    case 'will_pause':
      return false;
    default:
      return null; // includes requires_price_increase_consent and missing values
  }
}

export function mapSubscription(raw: unknown, fallbackEnv: RevenueCatEnvironment): SubscriptionItem | null {
  const parsed = subscriptionSchema.safeParse(raw);
  if (!parsed.success) return null;
  const s = parsed.data;
  const env = s.environment === 'sandbox' || s.environment === 'production' ? s.environment : fallbackEnv;
  return {
    entitlementKeys: (s.entitlements?.items ?? [])
      .map((item) => item.lookup_key ?? item.id ?? '')
      .filter(Boolean),
    productId: s.product_id ?? null,
    store: s.store ?? 'unknown',
    status: toStatus(s.status),
    givesAccess: s.gives_access === true,
    willRenew: toWillRenew(s.auto_renewal_status),
    currentPeriodEndsAt:
      typeof s.current_period_ends_at === 'number' ? new Date(s.current_period_ends_at) : null,
    environment: env,
  };
}

const defaultSleep = (ms: number) =>
  new Promise<void>((resolve) => {
    setTimeout(resolve, ms).unref();
  });

export function createRevenueCatHttpProvider(options: RevenueCatHttpOptions): RevenueCatProvider {
  const baseUrl = (options.baseUrl ?? 'https://api.revenuecat.com').replace(/\/+$/, '');
  const fetchImpl = options.fetchImpl ?? fetch;
  const sleep = options.sleep ?? defaultSleep;
  const timeoutMs = options.timeoutMs ?? 5_000;
  const maxRetries = options.maxRetries ?? 2;
  const maxPages = options.maxPages ?? 5;

  async function getJson(path: string): Promise<{ status: number; body: unknown }> {
    for (let attempt = 0; ; attempt += 1) {
      let response: Response;
      try {
        response = await fetchImpl(`${baseUrl}${path}`, {
          headers: { Authorization: `Bearer ${options.secretApiKey}`, Accept: 'application/json' },
          signal: AbortSignal.timeout(timeoutMs),
        });
      } catch {
        if (attempt < maxRetries) {
          await sleep(backoff(attempt));
          continue;
        }
        throw new ProviderError('revenuecat', 'unavailable', 'RevenueCat request failed or timed out');
      }

      if (response.status === 429 || response.status >= 500) {
        if (attempt < maxRetries) {
          const retryAfter = Number(response.headers.get('retry-after'));
          await sleep(
            Number.isFinite(retryAfter) && retryAfter > 0
              ? Math.min(retryAfter * 1000, 2_000)
              : backoff(attempt),
          );
          continue;
        }
        throw new ProviderError('revenuecat', 'unavailable', `RevenueCat responded ${response.status}`);
      }
      if (response.status === 404) return { status: 404, body: null };
      if (response.status === 401 || response.status === 403) {
        throw new ProviderError(
          'revenuecat',
          'rejected',
          `RevenueCat rejected the API key (${response.status})`,
          false,
        );
      }
      if (!response.ok) {
        throw new ProviderError('revenuecat', 'rejected', `RevenueCat responded ${response.status}`, false);
      }
      try {
        return { status: response.status, body: await response.json() };
      } catch {
        throw new ProviderError('revenuecat', 'invalid_response', 'RevenueCat returned invalid JSON', false);
      }
    }
  }

  return {
    async getSubscriber(billingId: string): Promise<SubscriberSnapshot> {
      const project = encodeURIComponent(options.projectId);
      const customer = encodeURIComponent(billingId);
      let path: string | null =
        `/v2/projects/${project}/customers/${customer}/subscriptions?environment=${options.environment}&limit=100`;
      const subscriptions: SubscriptionItem[] = [];

      for (let page = 0; path && page < maxPages; page += 1) {
        const { status, body } = await getJson(path);
        if (status === 404) break; // unknown customer: never subscribed
        const list = listSchema.safeParse(body);
        if (!list.success) {
          throw new ProviderError(
            'revenuecat',
            'invalid_response',
            'RevenueCat list response was malformed',
            false,
          );
        }
        for (const raw of list.data.items) {
          const item = mapSubscription(raw, options.environment);
          if (item) subscriptions.push(item);
        }
        // next_page is a /v2/... path (or absent/null when done). Only follow same-API paths.
        const next = list.data.next_page;
        path = next?.startsWith('/v2/') ? next : null;
      }

      return { billingId, environment: options.environment, subscriptions, fetchedAt: options.clock.now() };
    },
  };
}

function backoff(attempt: number): number {
  const base = 250 * 2 ** attempt;
  return base + Math.floor(Math.random() * base);
}
