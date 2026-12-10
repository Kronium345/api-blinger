import { randomUUID } from 'node:crypto';
import { MongoMemoryReplSet } from 'mongodb-memory-server';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createApp } from '../../src/app.js';
import { createProviders, createServices, type Services } from '../../src/container.js';
import { createDatabase, type Database } from '../../src/database/mongo.js';
import { createModels, syncIndexes } from '../../src/database/models.js';
import { createMockAiProvider } from '../../src/integrations/openai/ai.mock.js';
import {
  createMockRevenueCatProvider,
  fictionalPlusSubscription,
} from '../../src/integrations/revenuecat/revenuecat.mock.js';
import { fixedClock } from '../../src/lib/clock.js';
import { createSubscriptionsService } from '../../src/modules/subscriptions/subscriptions.service.js';
import { captureLogger, testConfig } from '../helpers/test-app.js';

/**
 * End-to-end billing, usage, Spark Coach and deletion flows against a real MongoDB replica set.
 * FICTIONAL data only: `mock:` tokens, mocked RevenueCat and AI providers; no network.
 */
const WEBHOOK_AUTH = 'Bearer FICTIONAL-webhook-secret-0123456789abcdef';

let replSet: MongoMemoryReplSet | undefined;
let database: Database;
let uri: string;

beforeAll(async () => {
  if (process.env.MONGODB_TEST_URI) {
    uri = process.env.MONGODB_TEST_URI.replace(/\/[^/?]*(\?|$)/, '/blinger_billing_test$1');
  } else {
    replSet = await MongoMemoryReplSet.create({ replSet: { count: 1, storageEngine: 'wiredTiger' } });
    uri = replSet.getUri('blinger_billing_test');
  }
  database = createDatabase(
    { uri, serverSelectionTimeoutMs: 10_000, autoIndex: false },
    captureLogger().logger,
  );
  await database.connect();
  await syncIndexes(createModels(database.connection)); // autoIndex is off, as in production
});

afterAll(async () => {
  await database.connection.dropDatabase().catch(() => undefined);
  await database.disconnect();
  await replSet?.stop();
});

function makeApp(env: Record<string, string> = {}) {
  const clock = fixedClock('2026-01-15T12:00:00.000Z');
  const config = testConfig({
    MONGODB_URI: uri,
    REVENUECAT_WEBHOOK_AUTH: WEBHOOK_AUTH,
    REVENUECAT_ENVIRONMENT: 'sandbox',
    AI_ENABLED: 'true',
    OPENAI_API_KEY: 'sk-FICTIONAL-not-used',
    OPENAI_MODEL: 'fictional-model',
    AI_MONTHLY_BUDGET: '10',
    ...env,
  });
  const { logger, lines } = captureLogger();
  const revenueCat = createMockRevenueCatProvider('sandbox', clock);
  const ai = createMockAiProvider();
  const base = createProviders(config, clock);
  const providers = { ...base, revenueCat, ai: config.ai.enabled ? ai : base.ai };
  const services: Services = createServices({
    config,
    connection: database.connection,
    providers,
    clock,
    logger,
  });
  const app = createApp({
    config,
    logger,
    clock,
    database,
    providers,
    services,
    runtime: { shuttingDown: false },
  });
  return { app, clock, revenueCat, ai, services, logLines: lines };
}

const as = (subject: string) => ({ Authorization: `Bearer mock:${subject}` });

async function me(app: ReturnType<typeof makeApp>['app'], subject: string) {
  const res = await request(app).get('/api/v1/users/me').set(as(subject)).expect(200);
  return res.body.data as { id: string; billingId: string };
}

beforeEach(async () => {
  for (const collection of await database.connection.db!.collections()) await collection.deleteMany({});
});

describe('GET /users/me and billing IDs', () => {
  it('requires authentication', async () => {
    const { app } = makeApp();
    const res = await request(app).get('/api/v1/users/me').expect(401);
    expect(res.body.error.code).toBe('UNAUTHENTICATED');
    await request(app).get('/api/v1/users/me').set('Authorization', 'Bearer not-a-valid-token').expect(401);
  });

  it('creates the account on first sign-in with an opaque billing UUID, and is stable after that', async () => {
    const { app } = makeApp();
    const first = await me(app, 'fictional-ada');
    expect(first.billingId).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    expect(first.billingId).not.toBe(first.id);
    const again = await me(app, 'fictional-ada');
    expect(again).toEqual(first);
    const body = (await request(app).get('/api/v1/users/me').set(as('fictional-ada'))).body.data;
    expect(body).not.toHaveProperty('providerSubject');
    expect(body).not.toHaveProperty('verifiedEmail');
  });

  it('creates exactly one user under concurrent first requests', async () => {
    const { app, services } = makeApp();
    const results = await Promise.all(
      Array.from({ length: 8 }, () => request(app).get('/api/v1/users/me').set(as('fictional-race'))),
    );
    expect(new Set(results.map((r) => (r.body as { data: { id: string } }).data.id)).size).toBe(1);
    expect(await services.models.User.countDocuments()).toBe(1);
  });

  it('never accepts a billing ID from the client', async () => {
    const { app, revenueCat } = makeApp();
    const ada = await me(app, 'fictional-ada');
    const rory = await me(app, 'fictional-rory');
    revenueCat.setSubscriptions(rory.billingId, [
      fictionalPlusSubscription({ currentPeriodEndsAt: new Date('2026-02-15T00:00:00Z') }),
    ]);

    // Ada tries to claim Rory's subscription by sending his billing ID and premium flags.
    const res = await request(app)
      .post('/api/v1/subscriptions/sync')
      .set(as('fictional-ada'))
      .send({ billingId: rory.billingId, isPremium: true, plan: 'plus' })
      .expect(200);
    expect(res.body.data.plan).toBe('free');
    expect((await me(app, 'fictional-ada')).billingId).toBe(ada.billingId);
  });
});

describe('subscriptions', () => {
  it('is free until the server confirms the purchase with RevenueCat', async () => {
    const { app, revenueCat } = makeApp();
    const ada = await me(app, 'fictional-ada');

    let res = await request(app).get('/api/v1/subscriptions/me').set(as('fictional-ada')).expect(200);
    expect(res.body.data).toMatchObject({ plan: 'free', state: 'never_subscribed', activeEntitlements: [] });

    // The app finishes an SDK purchase; nothing changes until sync asks RevenueCat.
    revenueCat.setSubscriptions(ada.billingId, [
      fictionalPlusSubscription({ currentPeriodEndsAt: new Date('2026-02-15T12:00:00Z') }),
    ]);
    res = await request(app).post('/api/v1/subscriptions/sync').set(as('fictional-ada')).expect(200);
    expect(res.body.data).toMatchObject({
      plan: 'plus',
      state: 'active',
      activeEntitlements: ['blinger_plus'],
      expiresAt: '2026-02-15T12:00:00.000Z',
      willRenew: true,
      stale: false,
      capabilities: { incomingLikesList: true, undoLastPass: true },
    });
    res = await request(app).get('/api/v1/subscriptions/me').set(as('fictional-ada')).expect(200);
    expect(res.body.data.plan).toBe('plus');
  });

  it('ignores sandbox purchases on a production-environment server', async () => {
    const { app, revenueCat } = makeApp();
    const ada = await me(app, 'fictional-ada');
    revenueCat.setSubscriptions(ada.billingId, [
      fictionalPlusSubscription({
        currentPeriodEndsAt: new Date('2026-02-15T00:00:00Z'),
        environment: 'production',
      }),
    ]);
    const res = await request(app).post('/api/v1/subscriptions/sync').set(as('fictional-ada')).expect(200);
    expect(res.body.data.plan).toBe('free'); // this server is sandbox; production items never count here
  });

  it('serves verified unexpired Plus during an outage, but fails closed otherwise', async () => {
    const { app, revenueCat, clock } = makeApp();
    const ada = await me(app, 'fictional-ada');
    await me(app, 'fictional-rory');
    revenueCat.setSubscriptions(ada.billingId, [
      fictionalPlusSubscription({ currentPeriodEndsAt: new Date('2026-01-15T14:00:00Z') }),
    ]);
    await request(app).post('/api/v1/subscriptions/sync').set(as('fictional-ada')).expect(200);
    await request(app).get('/api/v1/subscriptions/me').set(as('fictional-rory')).expect(200);

    revenueCat.setOutage(true);
    clock.set('2026-01-15T12:10:00Z'); // cache is stale, provider is down
    let res = await request(app).get('/api/v1/subscriptions/me').set(as('fictional-ada')).expect(200);
    expect(res.body.data).toMatchObject({ plan: 'plus', stale: true });

    res = await request(app).get('/api/v1/subscriptions/me').set(as('fictional-rory')).expect(503);
    expect(res.body.error.code).toBe('PREMIUM_STATE_UNAVAILABLE');

    clock.set('2026-01-15T15:00:00Z'); // past the known expiry: never extended without confirmation
    await request(app).get('/api/v1/subscriptions/me').set(as('fictional-ada')).expect(503);
    await request(app).post('/api/v1/subscriptions/sync').set(as('fictional-ada')).expect(503);
  });

  it('never lets an older snapshot overwrite a newer one', async () => {
    const { services, revenueCat, clock } = makeApp();
    const user = await services.users.resolve({
      issuer: 'mock-issuer',
      subject: 'fictional-fence',
      authTime: undefined,
    });
    revenueCat.setSubscriptions(user.billingId, [
      fictionalPlusSubscription({ currentPeriodEndsAt: new Date('2026-03-01T00:00:00Z') }),
    ]);
    clock.set('2026-01-15T12:05:00Z');
    await services.subscriptions.refresh(user.billingId, 'sync');

    revenueCat.setSubscriptions(user.billingId, []);
    clock.set('2026-01-15T12:01:00Z'); // a slower response fetched earlier arrives late
    await services.subscriptions.refresh(user.billingId, 'webhook');

    const stored = await services.models.Subscription.findOne({ billingId: user.billingId }).lean();
    expect(stored?.items).toHaveLength(1);
    expect(stored?.fetchedAt.toISOString()).toBe('2026-01-15T12:05:00.000Z');
  });
});

describe('POST /webhooks/revenuecat', () => {
  const event = (overrides: Record<string, unknown>) => ({
    api_version: '1.0',
    event: {
      id: 'evt-fictional-1',
      type: 'INITIAL_PURCHASE',
      environment: 'SANDBOX',
      app_id: 'app_fictional',
      event_timestamp_ms: 1768478400000,
      ...overrides,
    },
  });

  it('rejects missing or wrong Authorization values', async () => {
    const { app } = makeApp();
    await request(app).post('/api/v1/webhooks/revenuecat').send(event({})).expect(401);
    await request(app)
      .post('/api/v1/webhooks/revenuecat')
      .set('Authorization', `${WEBHOOK_AUTH}x`)
      .send(event({}))
      .expect(401);
    await request(app)
      .post('/api/v1/webhooks/revenuecat')
      .set('Authorization', 'Bearer short')
      .send(event({}))
      .expect(401);
  });

  it('fails closed with 503 when no webhook secret is configured', async () => {
    const { app } = makeApp({ REVENUECAT_WEBHOOK_AUTH: '' });
    await request(app)
      .post('/api/v1/webhooks/revenuecat')
      .set('Authorization', WEBHOOK_AUTH)
      .send(event({}))
      .expect(503);
  });

  it('stores the event, reconciles from RevenueCat, and ignores duplicates', async () => {
    const { app, revenueCat, services } = makeApp();
    const ada = await me(app, 'fictional-ada');
    revenueCat.setSubscriptions(ada.billingId, [
      fictionalPlusSubscription({ currentPeriodEndsAt: new Date('2026-02-15T12:00:00Z') }),
    ]);
    const body = event({
      app_user_id: ada.billingId,
      original_app_user_id: ada.billingId,
      aliases: [ada.billingId, '$RCAnonymousID:fictional'],
    });

    let res = await request(app)
      .post('/api/v1/webhooks/revenuecat')
      .set('Authorization', WEBHOOK_AUTH)
      .send(body)
      .expect(200);
    expect(res.body.data.outcome).toBe('queued');
    res = await request(app)
      .post('/api/v1/webhooks/revenuecat')
      .set('Authorization', WEBHOOK_AUTH)
      .send(body)
      .expect(200);
    expect(res.body.data.outcome).toBe('duplicate');
    expect(await services.models.Outbox.countDocuments()).toBe(1);

    const callsBefore = revenueCat.calls;
    expect(await services.worker.drain()).toBe(1);
    expect(revenueCat.calls).toBe(callsBefore + 1); // state comes from RevenueCat, not the event body
    expect((await services.models.BillingEvent.findOne({ eventId: 'evt-fictional-1' }).lean())?.status).toBe(
      'processed',
    );

    res = await request(app).get('/api/v1/subscriptions/me').set(as('fictional-ada')).expect(200);
    expect(res.body.data.plan).toBe('plus');
  });

  it('converges on current state when events arrive out of order', async () => {
    const { app, revenueCat, services, clock } = makeApp();
    const ada = await me(app, 'fictional-ada');
    // Current truth: the subscription has expired.
    revenueCat.setSubscriptions(ada.billingId, [
      fictionalPlusSubscription({
        currentPeriodEndsAt: new Date('2026-01-10T00:00:00Z'),
        status: 'expired',
        givesAccess: false,
      }),
    ]);
    // EXPIRATION is delivered first, the older INITIAL_PURCHASE afterwards.
    for (const [id, type] of [
      ['evt-exp', 'EXPIRATION'],
      ['evt-buy', 'INITIAL_PURCHASE'],
    ]) {
      await request(app)
        .post('/api/v1/webhooks/revenuecat')
        .set('Authorization', WEBHOOK_AUTH)
        .send(event({ id, type, app_user_id: ada.billingId }))
        .expect(200);
      clock.set(new Date(clock.now().getTime() + 1_000));
      await services.worker.drain();
    }
    const res = await request(app).get('/api/v1/subscriptions/me').set(as('fictional-ada')).expect(200);
    expect(res.body.data).toMatchObject({ plan: 'free', state: 'expired' });
  });

  it('ignores other environments, disallowed apps and TEST events; quarantines unknown billing IDs', async () => {
    const { app, services } = makeApp({ REVENUECAT_ALLOWED_APP_IDS: 'app_fictional' });
    const post = (body: unknown) =>
      request(app)
        .post('/api/v1/webhooks/revenuecat')
        .set('Authorization', WEBHOOK_AUTH)
        .send(body as object)
        .expect(200);
    const unknownId = '11111111-1111-4111-8111-111111111111';

    expect(
      (await post(event({ id: 'e-prod', environment: 'PRODUCTION', app_user_id: unknownId }))).body.data
        .outcome,
    ).toBe('ignored');
    expect(
      (await post(event({ id: 'e-app', app_id: 'someone_elses_app', app_user_id: unknownId }))).body.data
        .outcome,
    ).toBe('ignored');
    expect(
      (await post(event({ id: 'e-test', type: 'TEST', app_user_id: unknownId }))).body.data.outcome,
    ).toBe('ignored');

    expect((await post(event({ id: 'e-unknown', app_user_id: unknownId }))).body.data.outcome).toBe('queued');
    await services.worker.drain();
    expect((await services.models.BillingEvent.findOne({ eventId: 'e-unknown' }).lean())?.status).toBe(
      'quarantined',
    );
    expect(await services.models.User.countDocuments()).toBe(0); // never auto-creates accounts
  });

  it('reconciles both sides of a TRANSFER', async () => {
    const { app, revenueCat, services } = makeApp();
    const ada = await me(app, 'fictional-ada');
    const rory = await me(app, 'fictional-rory');
    revenueCat.setSubscriptions(rory.billingId, [
      fictionalPlusSubscription({ currentPeriodEndsAt: new Date('2026-02-15T12:00:00Z') }),
    ]);
    await request(app)
      .post('/api/v1/webhooks/revenuecat')
      .set('Authorization', WEBHOOK_AUTH)
      .send(
        event({
          id: 'e-transfer',
          type: 'TRANSFER',
          transferred_from: [ada.billingId],
          transferred_to: [rory.billingId],
        }),
      )
      .expect(200);
    await services.worker.drain();
    expect((await services.models.Subscription.find({}).lean()).map((s) => s.billingId).sort()).toEqual(
      [ada.billingId, rory.billingId].sort(),
    );
  });

  it('logs minimal metadata only', async () => {
    const { app, logLines } = makeApp();
    const ada = await me(app, 'fictional-ada');
    await request(app)
      .post('/api/v1/webhooks/revenuecat')
      .set('Authorization', WEBHOOK_AUTH)
      .send(
        event({
          id: 'e-log',
          app_user_id: ada.billingId,
          price: 7.99,
          subscriber_attributes: { $email: { value: 'ada@example.test' } },
        }),
      )
      .expect(200);
    const logs = logLines.join('\n');
    expect(logs).not.toContain('ada@example.test');
    expect(logs).not.toContain(WEBHOOK_AUTH);
    expect(logs).not.toContain(ada.billingId);
  });
});

describe('usage and Spark Coach', () => {
  const coach = (
    app: ReturnType<typeof makeApp>['app'],
    subject: string,
    key: string,
    bio = 'I like hiking and books.',
  ) =>
    request(app)
      .post('/api/v1/ai/profile-coach')
      .set(as(subject))
      .set('Idempotency-Key', key)
      .send({ bio, interests: ['hiking'] });

  it('reports free limits on GET /usage/me', async () => {
    const { app } = makeApp();
    const res = await request(app).get('/api/v1/usage/me').set(as('fictional-ada')).expect(200);
    expect(res.body.data).toMatchObject({
      plan: 'free',
      passesMetered: false,
      quotas: {
        likes: { daily: { limit: 25, used: 0, remaining: 25, resetAt: '2026-01-16T00:00:00.000Z' } },
        undo: { daily: { limit: 0, remaining: 0 } },
        sparkCoach: { monthly: { limit: 3, used: 0, remaining: 3, resetAt: '2026-02-01T00:00:00.000Z' } },
      },
    });
  });

  it('returns 503 FEATURE_DISABLED without consuming allowance when AI is off', async () => {
    const { app } = makeApp({ AI_ENABLED: 'false' });
    const res = await coach(app, 'fictional-ada', 'key-disabled-1').expect(503);
    expect(res.body.error.code).toBe('FEATURE_DISABLED');
    const usage = await request(app).get('/api/v1/usage/me').set(as('fictional-ada')).expect(200);
    expect(usage.body.data.quotas.sparkCoach.monthly.used).toBe(0);
  });

  it('requires an Idempotency-Key and validates input', async () => {
    const { app } = makeApp();
    let res = await request(app)
      .post('/api/v1/ai/profile-coach')
      .set(as('fictional-ada'))
      .send({ bio: 'x' })
      .expect(400);
    expect(res.body.error.code).toBe('IDEMPOTENCY_KEY_REQUIRED');
    res = await request(app)
      .post('/api/v1/ai/profile-coach')
      .set(as('fictional-ada'))
      .set('Idempotency-Key', 'key-valid-1')
      .send({ bio: 'x', isPremium: true })
      .expect(400);
    expect(res.body.error.code).toBe('VALIDATION_ERROR');
  });

  it('enforces 3 free Spark Coach uses per month with replay and no double charge', async () => {
    const { app } = makeApp();
    const first = await coach(app, 'fictional-ada', 'key-ai-0001').expect(200);
    expect(first.body.data.aiGenerated).toBe(true);
    expect(first.body.data.options.length).toBeGreaterThanOrEqual(2);

    const replay = await coach(app, 'fictional-ada', 'key-ai-0001').expect(200);
    expect(replay.headers['idempotent-replayed']).toBe('true');
    expect(replay.body.data).toEqual(first.body.data);

    await coach(app, 'fictional-ada', 'key-ai-0001', 'a different body').expect(422);
    await coach(app, 'fictional-ada', 'key-ai-0002').expect(200);
    await coach(app, 'fictional-ada', 'key-ai-0003').expect(200);

    const over = await coach(app, 'fictional-ada', 'key-ai-0004').expect(429);
    expect(over.body.error).toMatchObject({
      code: 'QUOTA_EXCEEDED',
      details: { feature: 'ai', window: 'monthly', limit: 3, resetAt: '2026-02-01T00:00:00.000Z' },
    });
    expect(Number(over.headers['retry-after'])).toBeGreaterThan(0);

    const usage = await request(app).get('/api/v1/usage/me').set(as('fictional-ada')).expect(200);
    expect(usage.body.data.quotas.sparkCoach.monthly).toMatchObject({ used: 3, remaining: 0 });
  });

  it('never lets concurrent requests overrun the allowance', async () => {
    const { app } = makeApp();
    const results = await Promise.all(
      Array.from({ length: 6 }, (_, i) => coach(app, 'fictional-ada', `key-par-${i}000`)),
    );
    expect(results.filter((r) => r.status === 200)).toHaveLength(3);
    expect(results.filter((r) => r.status === 429)).toHaveLength(3);
  });

  it('does not charge for rejected content or provider failures', async () => {
    const { app, ai } = makeApp();
    let res = await coach(app, 'fictional-ada', 'key-flag-001', 'please [[flag]] this').expect(422);
    expect(res.body.error.code).toBe('CONTENT_REJECTED');
    ai.failNextCall();
    res = await coach(app, 'fictional-ada', 'key-fail-001').expect(503);
    expect(res.body.error.message).toContain('not used');
    // The failed key can be retried and succeeds.
    await coach(app, 'fictional-ada', 'key-fail-001').expect(200);
    const usage = await request(app).get('/api/v1/usage/me').set(as('fictional-ada')).expect(200);
    expect(usage.body.data.quotas.sparkCoach.monthly.used).toBe(1);
  });

  it('offers support instead of "rephrase" when self-harm is flagged, without charging', async () => {
    const { app } = makeApp();
    const res = await coach(app, 'fictional-ada', 'key-sh-0001', 'Fictional [[self-harm]] text').expect(422);
    expect(res.body.error).toMatchObject({ code: 'CONTENT_REJECTED', details: { support: 'self-harm' } });
    const other = await coach(app, 'fictional-ada', 'key-sh-0002', 'please [[flag]] this').expect(422);
    expect(other.body.error.details).toBeUndefined();
    const usage = await request(app).get('/api/v1/usage/me').set(as('fictional-ada')).expect(200);
    expect(usage.body.data.quotas.sparkCoach.monthly.used).toBe(0);
  });

  it('pauses Spark Coach for everyone once the monthly budget is spent, without using allowances', async () => {
    // 10 millionths of a dollar: the first mock call (about 30 + 50 tokens) uses it all.
    const { app, ai, logLines } = makeApp({ AI_MONTHLY_BUDGET: '0.00001' });
    await coach(app, 'fictional-ada', 'key-bud-0001').expect(200);
    const spend = await database.connection.db!.collection('ai_spend').findOne({ _id: '2026-01' as never });
    expect(spend).toMatchObject({ requests: 1 });
    expect(Object.keys(spend!).sort()).toEqual(['_id', 'costMicros', 'createdAt', 'requests', 'updatedAt']);

    const calls = ai.calls;
    for (const [subject, key] of [
      ['fictional-ada', 'key-bud-0002'],
      ['fictional-grace', 'key-bud-0003'],
    ] as const) {
      const res = await coach(app, subject, key).expect(503);
      expect(res.body.error.code).toBe('AI_PAUSED');
      expect(res.body.error.message).toContain('resting until next month');
      // 2026-01-15T12:00Z → 2026-02-01T00:00Z.
      expect(res.headers['retry-after']).toBe(String(16.5 * 24 * 3600));
    }
    expect(ai.calls).toBe(calls);
    expect(logLines.filter((l) => l.includes('monthly AI budget reached'))).toHaveLength(1);
    const usage = await request(app).get('/api/v1/usage/me').set(as('fictional-grace')).expect(200);
    expect(usage.body.data.quotas.sparkCoach.monthly.used).toBe(0);
  });

  it('gives Plus 40/month with at most 8/day, and keeps AI date ideas Plus-only', async () => {
    const { app, revenueCat } = makeApp();
    const plan = {
      area: 'Central Leeds',
      budgetPerPerson: { amount: 20, currency: 'GBP' },
      interests: ['art'],
    };
    let res = await request(app)
      .post('/api/v1/ai/date-planner')
      .set(as('fictional-ada'))
      .set('Idempotency-Key', 'key-date-free')
      .send(plan)
      .expect(403);
    expect(res.body.error.code).toBe('PLUS_REQUIRED');

    const ada = await me(app, 'fictional-ada');
    revenueCat.setSubscriptions(ada.billingId, [
      fictionalPlusSubscription({ currentPeriodEndsAt: new Date('2026-02-15T12:00:00Z') }),
    ]);
    await request(app).post('/api/v1/subscriptions/sync').set(as('fictional-ada')).expect(200);

    await request(app)
      .post('/api/v1/ai/date-planner')
      .set(as('fictional-ada'))
      .set('Idempotency-Key', 'key-date-plus')
      .send(plan)
      .expect(200);
    for (let i = 1; i < 8; i += 1) await coach(app, 'fictional-ada', `key-plus-${i}000`).expect(200);
    res = await coach(app, 'fictional-ada', 'key-plus-9000').expect(429);
    expect(res.body.error.details).toMatchObject({ window: 'daily', limit: 8 });

    const usage = await request(app).get('/api/v1/usage/me').set(as('fictional-ada')).expect(200);
    expect(usage.body.data.quotas.sparkCoach).toMatchObject({
      monthly: { limit: 40, used: 8 },
      daily: { limit: 8, used: 8, remaining: 0 },
    });
  });

  it('enforces like and undo limits for the likes routes (Phase 3) through the usage service', async () => {
    const { services } = makeApp();
    const user = await services.users.resolve({
      issuer: 'mock-issuer',
      subject: 'fictional-liker',
      authTime: undefined,
    });
    for (let i = 0; i < 25; i += 1) {
      await services.usage.consume({
        user,
        feature: 'likes',
        idempotencyKey: `like-${i}`,
        requestHash: `h${i}`,
      });
    }
    await expect(
      services.usage.consume({ user, feature: 'likes', idempotencyKey: 'like-25', requestHash: 'h25' }),
    ).rejects.toMatchObject({
      status: 429,
      code: 'QUOTA_EXCEEDED',
    });
    // A retried like is not charged twice.
    await expect(
      services.usage.consume({ user, feature: 'likes', idempotencyKey: 'like-0', requestHash: 'h0' }),
    ).resolves.toEqual({ replayed: true });
    await expect(
      services.usage.consume({ user, feature: 'undo', idempotencyKey: 'undo-1', requestHash: 'u1' }),
    ).rejects.toMatchObject({
      status: 403,
      code: 'PLUS_REQUIRED',
    });
  });

  it('releases reservations whose lease expired', async () => {
    const { services, clock } = makeApp();
    const user = await services.users.resolve({
      issuer: 'mock-issuer',
      subject: 'fictional-crash',
      authTime: undefined,
    });
    const reserved = await services.usage.reserve({
      user,
      feature: 'ai',
      idempotencyKey: 'key-crash-1',
      requestHash: 'h',
    });
    expect(reserved.kind).toBe('reserved');
    clock.set('2026-01-15T12:05:00Z');
    expect(await services.usage.recoverExpiredLeases()).toBe(1);
    const counter = await services.models.UsageCounter.findOne({ userId: user.id, feature: 'ai' }).lean();
    expect(counter).toMatchObject({ used: 0, reserved: 0 });
  });
});

describe('DELETE /users/me', () => {
  it('requires a recent sign-in', async () => {
    const { app } = makeApp();
    const res = await request(app).delete('/api/v1/users/me').set(as('fictional-ada')).expect(401);
    expect(res.body.error.code).toBe('REAUTH_REQUIRED');
  });

  it('disables immediately, deletes durably, and keeps only pseudonymous billing records', async () => {
    const { app, services, revenueCat } = makeApp();
    const ada = await me(app, 'fictional-ada');
    revenueCat.setSubscriptions(ada.billingId, [
      fictionalPlusSubscription({ currentPeriodEndsAt: new Date('2026-02-15T12:00:00Z') }),
    ]);
    await request(app).post('/api/v1/subscriptions/sync').set(as('fictional-ada')).expect(200);
    await request(app)
      .post('/api/v1/ai/profile-coach')
      .set(as('fictional-ada'))
      .set('Idempotency-Key', 'key-before-del')
      .send({ bio: 'hello there' })
      .expect(200);

    const res = await request(app)
      .delete('/api/v1/users/me')
      .set({ Authorization: 'Bearer mock:fictional-ada:fresh' })
      .expect(202);
    expect(res.body.data).toMatchObject({
      status: 'deleting',
      manageSubscription: { ios: expect.any(String), android: expect.any(String) },
    });
    expect(res.body.data.subscriptionNotice).toContain('does not cancel');

    // Disabled immediately, before the job runs.
    expect(
      (await request(app).get('/api/v1/subscriptions/me').set(as('fictional-ada')).expect(403)).body.error
        .code,
    ).toBe('ACCOUNT_DISABLED');
    // Idempotent while pending.
    await request(app)
      .delete('/api/v1/users/me')
      .set({ Authorization: 'Bearer mock:fictional-ada:fresh' })
      .expect(403);

    await services.worker.drain();
    const tombstone = await services.models.User.findById(ada.id)
      .select('+providerSubject +verifiedEmail')
      .lean();
    expect(tombstone).toMatchObject({
      status: 'deleted',
      providerSubject: `deleted:${ada.id}`,
      billingId: ada.billingId,
    });
    expect(tombstone?.verifiedEmail).toBeUndefined();
    expect(await services.models.UsageCounter.countDocuments({ userId: ada.id })).toBe(0);
    expect(await services.models.UsageOperation.countDocuments({ userId: ada.id })).toBe(0);
    expect(await services.models.Subscription.countDocuments({ billingId: ada.billingId })).toBe(1);

    // Signing in again starts a brand-new account with a new billing ID.
    const fresh = await me(app, 'fictional-ada');
    expect(fresh.id).not.toBe(ada.id);
    expect(fresh.billingId).not.toBe(ada.billingId);
  });
});

describe('sandbox purchases on a production server (App Review and named testers only)', () => {
  const ends = new Date('2026-02-15T00:00:00Z');

  function setup(testers: string[]) {
    const clock = fixedClock('2026-01-15T12:00:00.000Z');
    const models = createModels(database.connection);
    const revenueCat = createMockRevenueCatProvider('production', clock);
    const service = createSubscriptionsService({
      models,
      revenueCat,
      environment: 'production',
      sandboxTesterEmails: testers,
      clock,
      logger: captureLogger().logger,
    });
    const user = async (email: string | null) => {
      const created = await models.User.create({
        providerIssuer: 'email',
        providerSubject: `FICTIONAL-${randomUUID()}`,
        ...(email ? { verifiedEmail: email } : {}),
      });
      return created.billingId;
    };
    return { service, revenueCat, user };
  }

  it('lets the review account and listed testers use App Store and Play sandbox purchases', async () => {
    const { service, revenueCat, user } = setup(['Reviewer@Example.invalid', 'tester@example.invalid']);
    const reviewer = await user('reviewer@example.invalid'); // matched case-insensitively
    const tester = await user('tester@example.invalid');
    revenueCat.setSubscriptions(reviewer, [fictionalPlusSubscription({ currentPeriodEndsAt: ends })]);
    revenueCat.setSubscriptions(tester, [
      fictionalPlusSubscription({ currentPeriodEndsAt: ends, store: 'play_store' }),
    ]);
    expect((await service.refresh(reviewer, 'sync')).plan).toBe('plus');
    expect((await service.refresh(tester, 'sync')).plan).toBe('plus');
  });

  it('never gives anyone else Plus from a sandbox purchase', async () => {
    const { service, revenueCat, user } = setup(['reviewer@example.invalid']);
    const member = await user('someone@example.invalid');
    const noEmail = await user(null);
    for (const billingId of [member, noEmail]) {
      revenueCat.setSubscriptions(billingId, [fictionalPlusSubscription({ currentPeriodEndsAt: ends })]);
      expect((await service.refresh(billingId, 'sync')).plan).toBe('free');
    }
  });

  it('never counts RevenueCat Test Store purchases, even for a tester', async () => {
    const { service, revenueCat, user } = setup(['reviewer@example.invalid']);
    const reviewer = await user('reviewer@example.invalid');
    revenueCat.setSubscriptions(reviewer, [
      fictionalPlusSubscription({ currentPeriodEndsAt: ends, store: 'test_store' }),
    ]);
    expect((await service.refresh(reviewer, 'sync')).plan).toBe('free');
  });

  it('still counts real production purchases for everyone', async () => {
    const { service, revenueCat, user } = setup([]);
    const member = await user('someone-else@example.invalid');
    revenueCat.setSubscriptions(member, [
      fictionalPlusSubscription({ currentPeriodEndsAt: ends, environment: 'production' }),
    ]);
    expect((await service.refresh(member, 'sync')).plan).toBe('plus');
  });
});
