import { MongoMemoryReplSet } from 'mongodb-memory-server';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createApp } from '../../src/app.js';
import { createProviders, createServices } from '../../src/container.js';
import { createDatabase, type Database } from '../../src/database/mongo.js';
import { createModels, syncIndexes } from '../../src/database/models.js';
import {
  createMockRevenueCatProvider,
  fictionalPlusSubscription,
} from '../../src/integrations/revenuecat/revenuecat.mock.js';
import { fixedClock } from '../../src/lib/clock.js';
import { captureLogger, testConfig } from '../helpers/test-app.js';

/**
 * Sign-in sessions, discovery, likes, matches, undo, blocks and reports against a real MongoDB
 * replica set. FICTIONAL data only: `mock:` identity tokens and invented profiles.
 */
let replSet: MongoMemoryReplSet | undefined;
let database: Database;
let uri: string;

beforeAll(async () => {
  if (process.env.MONGODB_TEST_URI) {
    uri = process.env.MONGODB_TEST_URI.replace(/\/[^/?]*(\?|$)/, '/blinger_matching_test$1');
  } else {
    replSet = await MongoMemoryReplSet.create({ replSet: { count: 1, storageEngine: 'wiredTiger' } });
    uri = replSet.getUri('blinger_matching_test');
  }
  database = createDatabase(
    { uri, serverSelectionTimeoutMs: 10_000, autoIndex: false },
    captureLogger().logger,
  );
  await database.connect();
  await syncIndexes(createModels(database.connection));
});

afterAll(async () => {
  await database.connection.dropDatabase().catch(() => undefined);
  await database.disconnect();
  await replSet?.stop();
});

beforeEach(async () => {
  for (const collection of await database.connection.db!.collections()) await collection.deleteMany({});
});

function makeApp() {
  const clock = fixedClock('2026-01-15T12:00:00.000Z');
  const config = testConfig({ MONGODB_URI: uri });
  const { logger, lines } = captureLogger();
  const revenueCat = createMockRevenueCatProvider('sandbox', clock);
  const providers = { ...createProviders(config, clock), revenueCat };
  const services = createServices({ config, connection: database.connection, providers, clock, logger });
  const app = createApp({
    config,
    logger,
    clock,
    database,
    providers,
    services,
    runtime: { shuttingDown: false },
  });
  return { app, clock, revenueCat, services, logLines: lines };
}

type App = ReturnType<typeof makeApp>['app'];
interface Session {
  accessToken: string;
  refreshToken: string;
}

async function signIn(app: App, name: string, provider: 'apple' | 'google' = 'google'): Promise<Session> {
  const res = await request(app)
    .post(`/api/v1/auth/${provider}`)
    .send({ idToken: `mock:${provider}:${name}` })
    .expect(200);
  expect(res.headers['cache-control']).toBe('no-store');
  return res.body.data as Session;
}
const bearer = (s: Session) => ({ Authorization: `Bearer ${s.accessToken}` });
let keyCounter = 0;
const key = () => ({ 'Idempotency-Key': `test-key-${++keyCounter}-abcdef` });

async function userId(app: App, s: Session): Promise<string> {
  return ((await request(app).get('/api/v1/users/me').set(bearer(s)).expect(200)).body.data as { id: string })
    .id;
}

/** A signed-in member who has finished onboarding (status active, with a visible profile). */
async function member(ctx: ReturnType<typeof makeApp>, name: string) {
  const session = await signIn(ctx.app, name);
  const id = await userId(ctx.app, session);
  await ctx.services.models.User.updateOne({ _id: id }, { $set: { status: 'active' } });
  await ctx.services.models.Profile.create([
    {
      _id: id,
      displayName: name,
      birthDate: new Date('1995-06-01T00:00:00Z'),
      areaLabel: 'Test Area',
      goals: ['long-term'],
      interests: ['Cooking'],
      isFixture: true,
    },
  ]);
  return { session, id };
}

const ids = (body: unknown) => (body as { data: { items: { id: string }[] } }).data.items.map((p) => p.id);

const like = (app: App, s: Session, targetId: string, action: 'like' | 'pass' = 'like') =>
  request(app).post('/api/v1/likes').set(bearer(s)).set(key()).send({ targetId, action });

describe('sign-in and sessions', () => {
  it('signs in, uses the access token, and keeps one account per provider identity', async () => {
    const { app } = makeApp();
    const first = await signIn(app, 'fictional-ada');
    const again = await signIn(app, 'fictional-ada');
    expect(await userId(app, first)).toBe(await userId(app, again));
    const other = await signIn(app, 'fictional-ada', 'apple');
    expect(await userId(app, other)).not.toBe(await userId(app, first));
  });

  it('rejects unverifiable ID tokens and wrong-provider tokens', async () => {
    const { app } = makeApp();
    await request(app).post('/api/v1/auth/google').send({ idToken: 'mock:apple:fictional-ada' }).expect(401);
    await request(app).post('/api/v1/auth/google').send({ idToken: 'not-a-real-token-at-all' }).expect(401);
    await request(app)
      .post('/api/v1/auth/facebook')
      .send({ idToken: 'mock:google:fictional-ada' })
      .expect(400);
  });

  it('rotates refresh tokens and revokes the family when an old one is reused', async () => {
    const { app } = makeApp();
    const s1 = await signIn(app, 'fictional-ada');
    const s2 = (
      await request(app).post('/api/v1/auth/refresh').send({ refreshToken: s1.refreshToken }).expect(200)
    ).body.data as Session;
    expect(s2.refreshToken).not.toBe(s1.refreshToken);
    await request(app).get('/api/v1/users/me').set(bearer(s2)).expect(200);

    // Someone replays the first (already rotated) token: both it and the current one stop working.
    await request(app).post('/api/v1/auth/refresh').send({ refreshToken: s1.refreshToken }).expect(401);
    await request(app).post('/api/v1/auth/refresh').send({ refreshToken: s2.refreshToken }).expect(401);
  });

  it('logout ends the session; other devices keep theirs', async () => {
    const { app } = makeApp();
    const phone = await signIn(app, 'fictional-ada');
    const tablet = await signIn(app, 'fictional-ada');
    await request(app).post('/api/v1/auth/logout').send({ refreshToken: phone.refreshToken }).expect(204);
    await request(app).post('/api/v1/auth/refresh').send({ refreshToken: phone.refreshToken }).expect(401);
    await request(app).post('/api/v1/auth/refresh').send({ refreshToken: tablet.refreshToken }).expect(200);
  });

  it('a fresh sign-in allows deletion; a refreshed one later does not; deletion ends every session', async () => {
    const { app, clock } = makeApp();
    const s = await signIn(app, 'fictional-ada');
    clock.set('2026-01-15T12:30:00Z');
    const refreshed = (
      await request(app).post('/api/v1/auth/refresh').send({ refreshToken: s.refreshToken }).expect(200)
    ).body.data as Session;
    const res = await request(app).delete('/api/v1/users/me').set(bearer(refreshed)).expect(401);
    expect(res.body.error.code).toBe('REAUTH_REQUIRED');

    const fresh = await signIn(app, 'fictional-ada');
    await request(app).delete('/api/v1/users/me').set(bearer(fresh)).expect(202);
    await request(app).post('/api/v1/auth/refresh').send({ refreshToken: fresh.refreshToken }).expect(401);
    await request(app)
      .post('/api/v1/auth/refresh')
      .send({ refreshToken: refreshed.refreshToken })
      .expect(401);
    await request(app).get('/api/v1/users/me').set(bearer(fresh)).expect(403);
  });
});

describe('discovery, likes and matches', () => {
  it('shows others, never yourself, and drops decided profiles', async () => {
    const ctx = makeApp();
    const ada = await member(ctx, 'ada');
    const bo = await member(ctx, 'bo');
    const cy = await member(ctx, 'cy');
    let res = await request(ctx.app).get('/api/v1/discovery').set(bearer(ada.session)).expect(200);
    expect(ids(res.body).sort()).toEqual([bo.id, cy.id].sort());
    expect(res.body.data.items[0]).not.toHaveProperty('dateOfBirth');

    await like(ctx.app, ada.session, bo.id, 'pass').expect(200);
    res = await request(ctx.app).get('/api/v1/discovery').set(bearer(ada.session)).expect(200);
    expect(ids(res.body)).toEqual([cy.id]);
    await like(ctx.app, ada.session, ada.id).expect(422);
  });

  it('a mutual like creates exactly one match, even when both like at the same moment', async () => {
    const ctx = makeApp();
    const ada = await member(ctx, 'ada');
    const bo = await member(ctx, 'bo');
    const [a, b] = await Promise.all([like(ctx.app, ada.session, bo.id), like(ctx.app, bo.session, ada.id)]);
    expect(a.status).toBe(200);
    expect(b.status).toBe(200);
    expect(a.body.data.matched || b.body.data.matched).toBe(true);
    expect(await ctx.services.models.Match.countDocuments()).toBe(1);
  });

  it('meters likes, never passes, and replays a retried like without charging twice', async () => {
    const ctx = makeApp();
    const ada = await member(ctx, 'ada');
    const bo = await member(ctx, 'bo');
    const cy = await member(ctx, 'cy');
    const retryKey = { 'Idempotency-Key': 'retry-key-0123456789' };
    await request(ctx.app)
      .post('/api/v1/likes')
      .set(bearer(ada.session))
      .set(retryKey)
      .send({ targetId: bo.id, action: 'like' })
      .expect(200);
    await request(ctx.app)
      .post('/api/v1/likes')
      .set(bearer(ada.session))
      .set(retryKey)
      .send({ targetId: bo.id, action: 'like' })
      .expect(200);
    await like(ctx.app, ada.session, cy.id, 'pass').expect(200);
    const usage = (await request(ctx.app).get('/api/v1/usage/me').set(bearer(ada.session)).expect(200)).body
      .data;
    expect(usage.quotas.likes.daily).toMatchObject({ limit: 25, used: 1, remaining: 24 });
    await request(ctx.app)
      .post('/api/v1/likes')
      .set(bearer(ada.session))
      .send({ targetId: cy.id, action: 'like' })
      .expect(400);
  });

  it('refuses likes past the daily allowance with QUOTA_EXCEEDED', async () => {
    const ctx = makeApp();
    const ada = await member(ctx, 'ada');
    // Targets need no session (and 26 sign-ins would trip the sign-in rate limit).
    const targets = Array.from({ length: 26 }, (_, i) => ({ id: `fixture-t${i}` }));
    await ctx.services.models.User.create(
      targets.map((t) => ({
        _id: t.id,
        providerIssuer: 'fixture',
        providerSubject: t.id,
        status: 'active' as const,
      })),
    );
    await ctx.services.models.Profile.create(
      targets.map((t) => ({
        _id: t.id,
        displayName: t.id,
        birthDate: new Date('1995-06-01T00:00:00Z'),
        areaLabel: 'Test Area',
        isFixture: true,
      })),
    );
    for (const t of targets.slice(0, 25)) await like(ctx.app, ada.session, t.id).expect(200);
    const res = await like(ctx.app, ada.session, targets[25]!.id).expect(429);
    expect(res.body.error).toMatchObject({
      code: 'QUOTA_EXCEEDED',
      details: { feature: 'likes', window: 'daily' },
    });
  });

  it('Free sees how many liked them; Plus sees who', async () => {
    const ctx = makeApp();
    const ada = await member(ctx, 'ada');
    const bo = await member(ctx, 'bo');
    await like(ctx.app, bo.session, ada.id).expect(200);
    let res = await request(ctx.app).get('/api/v1/likes/received').set(bearer(ada.session)).expect(200);
    expect(res.body.data).toEqual({ count: 1, profiles: null });

    const me = (await request(ctx.app).get('/api/v1/users/me').set(bearer(ada.session))).body.data as {
      billingId: string;
    };
    ctx.revenueCat.setSubscriptions(me.billingId, [
      fictionalPlusSubscription({ currentPeriodEndsAt: new Date('2026-02-15T00:00:00Z') }),
    ]);
    await request(ctx.app).post('/api/v1/subscriptions/sync').set(bearer(ada.session)).expect(200);
    res = await request(ctx.app).get('/api/v1/likes/received').set(bearer(ada.session)).expect(200);
    expect(res.body.data.count).toBe(1);
    expect((res.body as { data: { profiles: { id: string }[] } }).data.profiles.map((p) => p.id)).toEqual([
      bo.id,
    ]);
  });

  it('undo is Plus only and brings back only the last pass', async () => {
    const ctx = makeApp();
    const ada = await member(ctx, 'ada');
    const bo = await member(ctx, 'bo');
    const cy = await member(ctx, 'cy');
    await like(ctx.app, ada.session, bo.id, 'pass').expect(200);
    let res = await request(ctx.app)
      .post('/api/v1/likes/undo')
      .set(bearer(ada.session))
      .set(key())
      .expect(403);
    expect(res.body.error.code).toBe('PLUS_REQUIRED');

    const me = (await request(ctx.app).get('/api/v1/users/me').set(bearer(ada.session))).body.data as {
      billingId: string;
    };
    ctx.revenueCat.setSubscriptions(me.billingId, [
      fictionalPlusSubscription({ currentPeriodEndsAt: new Date('2026-02-15T00:00:00Z') }),
    ]);
    await request(ctx.app).post('/api/v1/subscriptions/sync').set(bearer(ada.session)).expect(200);

    res = await request(ctx.app).post('/api/v1/likes/undo').set(bearer(ada.session)).set(key()).expect(200);
    expect(res.body.data.profile.id).toBe(bo.id);
    res = await request(ctx.app).post('/api/v1/likes/undo').set(bearer(ada.session)).set(key()).expect(422);
    expect(res.body.error.code).toBe('NOTHING_TO_UNDO');

    await like(ctx.app, ada.session, cy.id).expect(200); // the last decision is a like: nothing to undo
    await request(ctx.app).post('/api/v1/likes/undo').set(bearer(ada.session)).set(key()).expect(422);
    const usage = (await request(ctx.app).get('/api/v1/usage/me').set(bearer(ada.session))).body.data;
    expect(usage.quotas.undo.daily.used).toBe(1); // refused undos are not charged
  });
});

describe('blocks and reports', () => {
  it('a block hides both members from each other, ends the match and stops likes', async () => {
    const ctx = makeApp();
    const ada = await member(ctx, 'ada');
    const bo = await member(ctx, 'bo');
    await like(ctx.app, ada.session, bo.id).expect(200);
    await like(ctx.app, bo.session, ada.id).expect(200);

    await request(ctx.app)
      .post('/api/v1/blocks')
      .set(bearer(bo.session))
      .send({ targetId: ada.id })
      .expect(201);
    const match = await ctx.services.models.Match.findOne().lean<{ endedReason?: string }>();
    expect(match?.endedReason).toBe('blocked');

    for (const s of [ada.session, bo.session]) {
      const res = await request(ctx.app).get('/api/v1/discovery').set(bearer(s)).expect(200);
      expect(res.body.data.items).toEqual([]);
    }
    await like(ctx.app, ada.session, bo.id, 'pass').expect(404);
    const received = await request(ctx.app).get('/api/v1/likes/received').set(bearer(bo.session)).expect(200);
    expect(received.body.data.count).toBe(0);

    const list = await request(ctx.app).get('/api/v1/blocks').set(bearer(bo.session)).expect(200);
    expect(list.body.data.items).toMatchObject([{ blockedId: ada.id, displayName: 'ada' }]);
    await request(ctx.app).delete(`/api/v1/blocks/${ada.id}`).set(bearer(bo.session)).expect(204);
    await request(ctx.app)
      .post('/api/v1/blocks')
      .set(bearer(bo.session))
      .send({ targetId: bo.id })
      .expect(422);
  });

  it('a report is stored for moderation and blocks the member', async () => {
    const ctx = makeApp();
    const ada = await member(ctx, 'ada');
    const bo = await member(ctx, 'bo');
    const res = await request(ctx.app)
      .post('/api/v1/reports')
      .set(bearer(ada.session))
      .send({ targetId: bo.id, reason: 'scam', details: 'Asked for money' })
      .expect(201);
    expect(res.body.data.status).toBe('received');
    expect(await ctx.services.models.Report.countDocuments({ reporterId: ada.id, status: 'open' })).toBe(1);
    expect(await ctx.services.models.Block.countDocuments({ blockerId: ada.id, blockedId: bo.id })).toBe(1);
    await request(ctx.app)
      .post('/api/v1/reports')
      .set(bearer(ada.session))
      .send({ targetId: bo.id, reason: 'not-a-reason' })
      .expect(400);
  });
});

describe('plan catalog', () => {
  it('/subscriptions/me includes both plans from the server limits', async () => {
    const { app } = makeApp();
    const s = await signIn(app, 'fictional-ada');
    const res = await request(app).get('/api/v1/subscriptions/me').set(bearer(s)).expect(200);
    expect(res.body.data.catalog).toMatchObject({
      free: {
        limits: { likes: { daily: 25 }, undo: { daily: 0 }, sparkCoach: { monthly: 3 } },
        capabilities: { incomingLikesList: false },
      },
      plus: {
        limits: { likes: { daily: 75 }, undo: { daily: 5 }, sparkCoach: { monthly: 40, daily: 8 } },
        capabilities: { incomingLikesList: true },
      },
    });
  });
});
