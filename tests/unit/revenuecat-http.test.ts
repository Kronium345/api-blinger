import { describe, expect, it, vi } from 'vitest';
import {
  createRevenueCatHttpProvider,
  mapSubscription,
} from '../../src/integrations/revenuecat/revenuecat.http.js';
import { ProviderError } from '../../src/integrations/provider-errors.js';
import { fixedClock } from '../../src/lib/clock.js';

const BILLING_ID = '00000000-0000-4000-8000-00000000a0a0'; // fictional
const SECRET = 'sk_FICTIONAL_test_key_not_real';

/** Fictional v2 subscription object (shape from the RevenueCat API v2 docs). */
const plusSub = {
  object: 'subscription',
  id: 'sub_fictional',
  product_id: 'prod_fictional',
  status: 'active',
  gives_access: true,
  auto_renewal_status: 'will_renew',
  current_period_ends_at: Date.parse('2026-02-15T00:00:00Z'),
  environment: 'sandbox',
  store: 'app_store',
  entitlements: {
    object: 'list',
    items: [{ object: 'entitlement', id: 'entl_x', lookup_key: 'blinger_plus' }],
  },
  future_field_we_do_not_know: { anything: true },
};

function json(status: number, body: unknown, headers: Record<string, string> = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', ...headers },
  });
}

function provider(fetchImpl: typeof fetch) {
  return createRevenueCatHttpProvider({
    secretApiKey: SECRET,
    projectId: 'proj_fictional',
    environment: 'sandbox',
    clock: fixedClock('2026-01-15T00:00:00Z'),
    fetchImpl,
    sleep: () => Promise.resolve(),
  });
}

describe('RevenueCat v2 HTTP adapter', () => {
  it('calls the project-scoped subscriptions endpoint with the secret key and maps the result', async () => {
    const fetchImpl = vi.fn((_url: string | URL | Request, _init?: RequestInit) =>
      Promise.resolve(json(200, { object: 'list', items: [plusSub], next_page: null })),
    );
    const snapshot = await provider(fetchImpl).getSubscriber(BILLING_ID);

    const [url, init] = fetchImpl.mock.calls[0]!;
    expect(url instanceof Request ? url.url : url.toString()).toBe(
      `https://api.revenuecat.com/v2/projects/proj_fictional/customers/${BILLING_ID}/subscriptions?environment=sandbox&limit=100`,
    );
    expect((init?.headers as Record<string, string>).Authorization).toBe(`Bearer ${SECRET}`);
    expect(snapshot.subscriptions).toEqual([
      {
        entitlementKeys: ['blinger_plus'],
        productId: 'prod_fictional',
        store: 'app_store',
        status: 'active',
        givesAccess: true,
        willRenew: true,
        currentPeriodEndsAt: new Date('2026-02-15T00:00:00Z'),
        environment: 'sandbox',
      },
    ]);
  });

  it('treats an unknown customer (404) as never subscribed without creating anything', async () => {
    const fetchImpl = vi.fn(() => Promise.resolve(json(404, { type: 'resource_missing' })));
    const snapshot = await provider(fetchImpl).getSubscriber(BILLING_ID);
    expect(snapshot.subscriptions).toEqual([]);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it('follows next_page pagination', async () => {
    const fetchImpl = vi
      .fn()
      .mockResolvedValueOnce(
        json(200, {
          items: [plusSub],
          next_page: `/v2/projects/proj_fictional/customers/${BILLING_ID}/subscriptions?starting_after=sub_fictional`,
        }),
      )
      .mockResolvedValueOnce(json(200, { items: [{ ...plusSub, id: 'sub_2' }] }));
    const snapshot = await provider(fetchImpl).getSubscriber(BILLING_ID);
    expect(snapshot.subscriptions).toHaveLength(2);
    expect(String(fetchImpl.mock.calls[1]![0])).toContain('starting_after=sub_fictional');
  });

  it('retries 429/5xx with bounded attempts, then fails as retryable', async () => {
    const fetchImpl = vi
      .fn()
      .mockResolvedValueOnce(json(429, { type: 'rate_limit_error' }, { 'retry-after': '1' }))
      .mockResolvedValueOnce(json(200, { items: [] }));
    await expect(
      provider(fetchImpl as unknown as typeof fetch).getSubscriber(BILLING_ID),
    ).resolves.toBeDefined();
    expect(fetchImpl).toHaveBeenCalledTimes(2);

    const failing = vi.fn(() => Promise.resolve(json(503, {})));
    await expect(
      provider(failing as unknown as typeof fetch).getSubscriber(BILLING_ID),
    ).rejects.toMatchObject({
      kind: 'unavailable',
      retryable: true,
    });
    expect(failing).toHaveBeenCalledTimes(3);
  });

  it('reports a rejected key without leaking the key or response body', async () => {
    const fetchImpl = vi.fn(() => Promise.resolve(json(401, { message: `bad key ${SECRET}` })));
    const error = await provider(fetchImpl as unknown as typeof fetch)
      .getSubscriber(BILLING_ID)
      .catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ProviderError);
    expect((error as Error).message).not.toContain(SECRET);
    expect((error as ProviderError).retryable).toBe(false);
  });

  it('maps unknown statuses and renewal states conservatively', () => {
    const item = mapSubscription(
      { ...plusSub, status: 'brand_new_status', auto_renewal_status: 'requires_price_increase_consent' },
      'sandbox',
    );
    expect(item?.status).toBe('unknown');
    expect(item?.willRenew).toBeNull();
    expect(mapSubscription({ ...plusSub, gives_access: 'yes' }, 'sandbox')).toBeNull();
  });
});
