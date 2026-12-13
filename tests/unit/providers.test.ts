import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { createProviders } from '../../src/container.js';
import { createMockAiProvider } from '../../src/integrations/openai/ai.mock.js';
import { ProviderError } from '../../src/integrations/provider-errors.js';
import {
  createMockRevenueCatProvider,
  fictionalPlusSubscription,
} from '../../src/integrations/revenuecat/revenuecat.mock.js';
import { PLUS_ENTITLEMENT_ID } from '../../src/integrations/revenuecat/revenuecat.provider.js';
import { createMockStorageProvider } from '../../src/integrations/storage/storage.mock.js';
import { fixedClock } from '../../src/lib/clock.js';
import { createMockIdentityProvider } from '../../src/modules/auth/identity-provider.mock.js';
import { fictionalMembers } from '../fixtures/fictional.js';
import { testConfig } from '../helpers/test-app.js';
import { AGE_ASSURANCE_PROD } from '../helpers/test-app.js';

describe('provider wiring', () => {
  it('uses disabled, fail-closed providers in production', async () => {
    const config = testConfig({
      NODE_ENV: 'production',
      ...AGE_ASSURANCE_PROD,
      PUBLIC_API_URL: 'https://api.blinger.example',
      CORS_ORIGINS: 'https://app.blinger.example',
      MODERATION_HASH_SECRET: 'fictional-moderation-hash-secret-0123456789',
    });
    const providers = createProviders(config);
    await expect(
      providers.identity.verifyIdToken('google', fictionalMembers.ada.idToken),
    ).rejects.toMatchObject({
      kind: 'not_configured',
    });
    await expect(providers.revenueCat.getSubscriber(fictionalMembers.ada.billingId)).rejects.toBeInstanceOf(
      ProviderError,
    );
    await expect(providers.storage.headObject('k')).rejects.toBeInstanceOf(ProviderError);
    // Push is the one live adapter by default in production (plan 15: Expo Push, no secret needed).
    expect('sent' in providers.push).toBe(false);
    const off = createProviders(
      testConfig({
        NODE_ENV: 'production',
        ...AGE_ASSURANCE_PROD,
        PUBLIC_API_URL: 'https://api.blinger.example',
        CORS_ORIGINS: 'https://app.blinger.example',
        MODERATION_HASH_SECRET: 'fictional-moderation-hash-secret-0123456789',
        PUSH_PROVIDER: 'off',
      }),
    );
    await expect(off.push.send([])).rejects.toBeInstanceOf(ProviderError);
  });

  it('answers an expired or invalid session token with 401 in production, so the app refreshes', async () => {
    const config = testConfig({
      NODE_ENV: 'production',
      ...AGE_ASSURANCE_PROD,
      PUBLIC_API_URL: 'https://api.blinger.example',
      CORS_ORIGINS: 'https://app.blinger.example',
      MODERATION_HASH_SECRET: 'fictional-moderation-hash-secret-0123456789',
      ACCESS_TOKEN_SECRET: 'fictional-access-token-secret-0123456789abcdef',
      REFRESH_TOKEN_PEPPER: 'fictional-refresh-token-pepper-0123456789abcdef',
    });
    const signedAt = new Date('2026-12-13T20:25:00Z');
    const issuer = createProviders(config, fixedClock(signedAt));
    const { token: accessToken } = await issuer.sessionTokens!.sign({
      userId: 'fictional-user',
      authTime: signedAt,
      sessionId: 'fictional-session',
      now: signedAt,
    });
    // Still valid a minute later.
    const soon = createProviders(config, fixedClock(new Date(signedAt.getTime() + 60_000)));
    await expect(soon.accessToken.verify(accessToken)).resolves.toMatchObject({ subject: 'fictional-user' });
    // Expired after its 15 minutes, and a malformed token: 401, never 503.
    const later = createProviders(config, fixedClock(new Date(signedAt.getTime() + 16 * 60_000)));
    await expect(later.accessToken.verify(accessToken)).rejects.toMatchObject({ status: 401 });
    await expect(later.accessToken.verify('a.b.c')).rejects.toMatchObject({ status: 401 });
  });

  it('keeps AI disabled unless AI_ENABLED', async () => {
    const providers = createProviders(testConfig());
    await expect(providers.ai.moderate('hello')).rejects.toMatchObject({ kind: 'not_configured' });
  });
});

describe('mock identity provider', () => {
  it('accepts only matching mock tokens', async () => {
    const identity = createMockIdentityProvider();
    await expect(identity.verifyIdToken('google', fictionalMembers.ada.idToken)).resolves.toMatchObject({
      subject: 'google|fictional-ada',
    });
    await expect(identity.verifyIdToken('apple', fictionalMembers.ada.idToken)).rejects.toBeInstanceOf(
      ProviderError,
    );
    await expect(identity.verifyIdToken('google', 'eyJhbGciOi.real.looking')).rejects.toBeInstanceOf(
      ProviderError,
    );
  });
});

describe('mock RevenueCat provider', () => {
  it('distinguishes never-subscribed, active and outage, and filters by environment', async () => {
    const clock = fixedClock('2026-01-15T00:00:00Z');
    const rc = createMockRevenueCatProvider('sandbox', clock);
    const { billingId } = fictionalMembers.rory;

    expect((await rc.getSubscriber(billingId)).subscriptions).toEqual([]);

    rc.setSubscriptions(billingId, [
      fictionalPlusSubscription({ currentPeriodEndsAt: new Date('2026-02-15T00:00:00Z') }),
      fictionalPlusSubscription({
        currentPeriodEndsAt: new Date('2026-02-15T00:00:00Z'),
        environment: 'production',
      }),
    ]);
    const snapshot = await rc.getSubscriber(billingId);
    expect(snapshot.environment).toBe('sandbox');
    expect(snapshot.subscriptions).toHaveLength(1);
    expect(snapshot.subscriptions[0]?.entitlementKeys).toEqual([PLUS_ENTITLEMENT_ID]);
    expect(snapshot.fetchedAt.toISOString()).toBe('2026-01-15T00:00:00.000Z');

    rc.setOutage(true);
    await expect(rc.getSubscriber(billingId)).rejects.toMatchObject({ kind: 'unavailable', retryable: true });
  });
});

describe('mock AI provider', () => {
  const schema = z.object({ options: z.array(z.string()).min(2).max(3) });

  it('validates scripted output with the request schema', async () => {
    const ai = createMockAiProvider({ 'profile-coach': { options: ['Fictional A', 'Fictional B'] } });
    const result = await ai.generate({
      feature: 'profile-coach',
      instructions: 'Rewrite the bio.',
      input: 'I like hiking.',
      outputSchema: schema,
      maxOutputTokens: 350,
    });
    expect(result.output.options).toHaveLength(2);
    expect(result.usage.model).toBe('mock-model');
  });

  it('rejects invalid output and simulates outages', async () => {
    const ai = createMockAiProvider({ 'profile-coach': { options: [] } });
    const request = {
      feature: 'profile-coach' as const,
      instructions: 'x',
      input: 'y',
      outputSchema: schema,
      maxOutputTokens: 10,
    };
    await expect(ai.generate(request)).rejects.toMatchObject({ kind: 'invalid_response' });
    ai.failNextCall();
    await expect(ai.generate(request)).rejects.toMatchObject({ kind: 'unavailable' });
    expect(ai.calls).toBe(2);
  });
});

describe('mock storage provider', () => {
  it('issues non-routable signed URLs and reports only real objects', async () => {
    const storage = createMockStorageProvider(fixedClock('2026-01-15T00:00:00Z'));
    const upload = await storage.createSignedUpload('uploads/abc', {
      contentType: 'image/jpeg',
      maxBytes: 5_000_000,
      expiresInSeconds: 300,
    });
    expect(new URL(upload.url).hostname.endsWith('.invalid')).toBe(true);
    expect(upload.expiresAt.toISOString()).toBe('2026-01-15T00:05:00.000Z');
    expect(await storage.headObject('uploads/abc')).toBeNull();
  });
});
