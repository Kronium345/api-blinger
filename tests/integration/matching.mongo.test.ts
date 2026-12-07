import { randomUUID } from 'node:crypto';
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
      gender: 'woman',
      showMe: 'everyone',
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
        gender: 'woman' as const,
        showMe: 'everyone' as const,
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

describe('matches and Break the Ice', () => {
  async function matched(ctx: ReturnType<typeof makeApp>, a: string, b: string) {
    const x = await member(ctx, a);
    const y = await member(ctx, b);
    await like(ctx.app, x.session, y.id).expect(200);
    const res = await like(ctx.app, y.session, x.id).expect(200);
    return { x, y, matchId: res.body.data.matchId as string };
  }
  const answer = (app: App, s: Session, matchId: string, text: string) =>
    request(app)
      .put(`/api/v1/matches/${matchId}/icebreaker`)
      .set(bearer(s))
      .set(key())
      .send({ answer: text });

  it('lists the match for both members with the same question; others get 404', async () => {
    const ctx = makeApp();
    const { x, y, matchId } = await matched(ctx, 'ada', 'bo');
    const cy = await member(ctx, 'cy');
    for (const [s, otherName] of [
      [x.session, 'bo'],
      [y.session, 'ada'],
    ] as const) {
      const list = await request(ctx.app).get('/api/v1/matches').set(bearer(s)).expect(200);
      expect(list.headers['cache-control']).toBe('no-store');
      expect(list.body.data.items).toMatchObject([
        { matchId, profile: { displayName: otherName }, icebreaker: { status: 'your_turn' } },
      ]);
      expect(list.body.data.items[0].profile.birthDate).toBeUndefined();
    }
    const a = await request(ctx.app).get(`/api/v1/matches/${matchId}`).set(bearer(x.session)).expect(200);
    const b = await request(ctx.app).get(`/api/v1/matches/${matchId}`).set(bearer(y.session)).expect(200);
    expect(a.body.data.icebreaker.question).toBeTruthy();
    expect(a.body.data.icebreaker.promptId).toBe(b.body.data.icebreaker.promptId);
    await request(ctx.app).get(`/api/v1/matches/${matchId}`).set(bearer(cy.session)).expect(404);
    await answer(ctx.app, cy.session, matchId, 'Hello').expect(404);
    await request(ctx.app)
      .post(`/api/v1/matches/${matchId}/unmatch`)
      .set(bearer(cy.session))
      .set(key())
      .expect(404);
  });

  it('reveals answers only once both have answered; answers are never edited', async () => {
    const ctx = makeApp();
    const { x, y, matchId } = await matched(ctx, 'ada', 'bo');
    const first = await answer(ctx.app, x.session, matchId, '  Finding a great bakery  ').expect(200);
    expect(first.body.data).toMatchObject({
      myAnswer: 'Finding a great bakery',
      theyAnswered: false,
      theirAnswer: null,
    });

    const before = await request(ctx.app)
      .get(`/api/v1/matches/${matchId}`)
      .set(bearer(y.session))
      .expect(200);
    expect(before.body.data.icebreaker).toMatchObject({
      myAnswer: null,
      theyAnswered: true,
      theirAnswer: null,
    });
    const listY = await request(ctx.app).get('/api/v1/matches').set(bearer(y.session)).expect(200);
    expect(listY.body.data.items[0].icebreaker.status).toBe('your_turn');
    const listX = await request(ctx.app).get('/api/v1/matches').set(bearer(x.session)).expect(200);
    expect(listX.body.data.items[0].icebreaker.status).toBe('waiting');

    const second = await answer(ctx.app, y.session, matchId, 'A long walk by the river').expect(200);
    expect(second.body.data.theirAnswer).toBe('Finding a great bakery');
    const after = await request(ctx.app).get(`/api/v1/matches/${matchId}`).set(bearer(x.session)).expect(200);
    expect(after.body.data.icebreaker.theirAnswer).toBe('A long walk by the river');

    // A retry with the same text is fine; a different answer is refused.
    await answer(ctx.app, x.session, matchId, 'Finding a great bakery').expect(200);
    const again = await answer(ctx.app, x.session, matchId, 'Something else').expect(409);
    expect(again.body.error.code).toBe('ALREADY_ANSWERED');
  });

  it('two answers at the same moment both end up revealed', async () => {
    const ctx = makeApp();
    const { x, y, matchId } = await matched(ctx, 'ada', 'bo');
    await Promise.all([
      answer(ctx.app, x.session, matchId, 'Tea').expect(200),
      answer(ctx.app, y.session, matchId, 'Coffee').expect(200),
    ]);
    const a = await request(ctx.app).get(`/api/v1/matches/${matchId}`).set(bearer(x.session)).expect(200);
    expect(a.body.data.icebreaker.theirAnswer).toBe('Coffee');
  });

  it('checks answer text like profile text', async () => {
    const ctx = makeApp();
    const { x, matchId } = await matched(ctx, 'ada', 'bo');
    const res = await answer(ctx.app, x.session, matchId, 'add me @someone').expect(400);
    expect(res.body.error).toMatchObject({ code: 'INVALID_TEXT', details: { field: 'answer' } });
    await answer(ctx.app, x.session, matchId, '   ').expect(400);
    await answer(ctx.app, x.session, matchId, 'x'.repeat(301)).expect(400);
    await request(ctx.app)
      .put(`/api/v1/matches/${matchId}/icebreaker`)
      .set(bearer(x.session))
      .send({ answer: 'Hi' })
      .expect(400);
  });

  it('unmatch ends it for both, deletes the answers, is idempotent and is permanent', async () => {
    const ctx = makeApp();
    const { x, y, matchId } = await matched(ctx, 'ada', 'bo');
    await answer(ctx.app, x.session, matchId, 'Tea').expect(200);
    await request(ctx.app)
      .post(`/api/v1/matches/${matchId}/unmatch`)
      .set(bearer(y.session))
      .set(key())
      .expect(204);
    await request(ctx.app)
      .post(`/api/v1/matches/${matchId}/unmatch`)
      .set(bearer(y.session))
      .set(key())
      .expect(204);
    for (const s of [x.session, y.session]) {
      const list = await request(ctx.app).get('/api/v1/matches').set(bearer(s)).expect(200);
      expect(list.body.data.items).toEqual([]);
      await request(ctx.app).get(`/api/v1/matches/${matchId}`).set(bearer(s)).expect(404);
      const discovery = await request(ctx.app).get('/api/v1/discovery').set(bearer(s)).expect(200);
      expect(ids(discovery.body)).toEqual([]);
    }
    expect(await ctx.services.models.IcebreakerResponse.countDocuments()).toBe(0);
    const match = await ctx.services.models.Match.findById(matchId).lean<{ endedReason?: string }>();
    expect(match?.endedReason).toBe('unmatched');
  });

  it('a block ends the match and deletes the answers', async () => {
    const ctx = makeApp();
    const { x, y, matchId } = await matched(ctx, 'ada', 'bo');
    await answer(ctx.app, x.session, matchId, 'Tea').expect(200);
    await request(ctx.app).post('/api/v1/blocks').set(bearer(y.session)).send({ targetId: x.id }).expect(201);
    expect(await ctx.services.models.IcebreakerResponse.countDocuments()).toBe(0);
    await request(ctx.app).get(`/api/v1/matches/${matchId}`).set(bearer(x.session)).expect(404);
  });

  it('a report copies the reported answer only if it had been revealed', async () => {
    const ctx = makeApp();
    const one = await matched(ctx, 'ada', 'bo');
    await answer(ctx.app, one.y.session, one.matchId, 'Unrevealed').expect(200);
    await request(ctx.app)
      .post('/api/v1/reports')
      .set(bearer(one.x.session))
      .send({ targetId: one.y.id, reason: 'harassment' })
      .expect(201);
    const r1 = await ctx.services.models.Report.findOne({ reporterId: one.x.id }).lean<{
      evidence?: unknown;
    }>();
    expect(r1?.evidence).toBeUndefined();

    const two = await matched(ctx, 'cy', 'di');
    await answer(ctx.app, two.x.session, two.matchId, 'Tea').expect(200);
    await answer(ctx.app, two.y.session, two.matchId, 'Something rude').expect(200);
    await request(ctx.app)
      .post('/api/v1/reports')
      .set(bearer(two.x.session))
      .send({ targetId: two.y.id, reason: 'harassment' })
      .expect(201);
    const r2 = await ctx.services.models.Report.findOne({ reporterId: two.x.id }).lean<{
      evidence?: { icebreakerAnswer: string; icebreakerQuestion: string };
    }>();
    expect(r2?.evidence?.icebreakerAnswer).toBe('Something rude');
    expect(r2?.evidence?.icebreakerQuestion).toBeTruthy();
    expect(await ctx.services.models.IcebreakerResponse.countDocuments()).toBe(0);
  });

  it('pages newest first and hides matches whose profile is no longer showable', async () => {
    const ctx = makeApp();
    const me = await member(ctx, 'ada');
    const others: { id: string }[] = [];
    // Fictional profiles inserted directly (32 sign-ins would hit the auth rate limit).
    for (let i = 0; i < 32; i++) {
      const id = `fixture-m${String(i).padStart(2, '0')}`;
      await ctx.services.models.Profile.create([
        {
          _id: id,
          displayName: `m${i}`,
          birthDate: new Date('1995-06-01T00:00:00Z'),
          areaLabel: 'Test Area',
          goals: ['long-term'],
          gender: 'woman',
          showMe: 'everyone',
          interests: ['Cooking'],
          isFixture: true,
        },
      ]);
      others.push({ id });
    }
    const M = ctx.services.models.Match;
    for (const [i, o] of others.entries()) {
      const pair = me.id < o.id ? { userA: me.id, userB: o.id } : { userA: o.id, userB: me.id };
      // Within the hour before the test clock: older matches with no messages would have expired (plan 13).
      const at = new Date(Date.UTC(2026, 0, 15, 11, i));
      await M.collection.insertOne({
        _id: randomUUID(),
        ...pair,
        createdAt: at,
        updatedAt: at,
        lastActivityAt: at,
      } as never);
    }
    await ctx.services.models.Profile.updateOne({ _id: others[31]!.id }, { $set: { visible: false } });
    const page1 = await request(ctx.app).get('/api/v1/matches').set(bearer(me.session)).expect(200);
    expect(page1.body.data.items).toHaveLength(30);
    expect(page1.body.data.items[0].profile.displayName).toBe('m30');
    const page2 = await request(ctx.app)
      .get(`/api/v1/matches?cursor=${page1.body.data.nextCursor as string}`)
      .set(bearer(me.session))
      .expect(200);
    const names = (page2.body as { data: { items: { profile: { displayName: string } }[] } }).data.items;
    expect(names.map((m) => m.profile.displayName)).toEqual(['m0']);
    expect(page2.body.data.nextCursor).toBeNull();
    await request(ctx.app).get('/api/v1/matches?cursor=nonsense').set(bearer(me.session)).expect(400);
  });

  it('needs a finished profile', async () => {
    const ctx = makeApp();
    const s = await signIn(ctx.app, 'newbie');
    const res = await request(ctx.app).get('/api/v1/matches').set(bearer(s)).expect(409);
    expect(res.body.error.code).toBe('PROFILE_REQUIRED');
  });
});

describe('chat', () => {
  async function matched(ctx: ReturnType<typeof makeApp>, a: string, b: string) {
    const x = await member(ctx, a);
    const y = await member(ctx, b);
    await like(ctx.app, x.session, y.id).expect(200);
    const res = await like(ctx.app, y.session, x.id).expect(200);
    return { x, y, matchId: res.body.data.matchId as string };
  }
  let clientCounter = 0;
  const send = (
    app: App,
    s: Session,
    matchId: string,
    body: string,
    clientId = `client-${++clientCounter}-abc`,
  ) => request(app).post(`/api/v1/matches/${matchId}/messages`).set(bearer(s)).send({ body, clientId });
  const read = (app: App, s: Session, matchId: string, query = '') =>
    request(app).get(`/api/v1/matches/${matchId}/messages${query}`).set(bearer(s));
  type Msg = { id: string; from: 'me' | 'them'; body: string; sentAt: string; clientId?: string };
  const items = (res: { body: unknown }) => (res.body as { data: { items: Msg[] } }).data.items;
  const cursorOf = (m: Msg) => `${Date.parse(m.sentAt)}-${m.id}`;

  it('both members send and read; anyone else, an ended match and a blocked pair get 404', async () => {
    const ctx = makeApp();
    const { x, y, matchId } = await matched(ctx, 'ada', 'bo');
    const sent = await send(ctx.app, x.session, matchId, '  Hello there  ', 'client-hello-1').expect(201);
    expect(sent.body.data).toMatchObject({ from: 'me', body: 'Hello there', clientId: 'client-hello-1' });
    const theirs = items(await read(ctx.app, y.session, matchId).expect(200));
    expect(theirs).toHaveLength(1);
    expect(theirs[0]).toMatchObject({ from: 'them', body: 'Hello there' });
    expect(theirs[0]).not.toHaveProperty('clientId');
    expect(items(await read(ctx.app, x.session, matchId).expect(200))[0]).toMatchObject({ from: 'me' });

    const cy = await member(ctx, 'cy');
    await read(ctx.app, cy.session, matchId).expect(404);
    await send(ctx.app, cy.session, matchId, 'Hi').expect(404);

    const other = await matched(ctx, 'di', 'ed');
    await request(ctx.app)
      .post('/api/v1/blocks')
      .set(bearer(other.x.session))
      .send({ targetId: other.y.id })
      .expect(201);
    await send(ctx.app, other.y.session, other.matchId, 'Hi').expect(404);
    await read(ctx.app, other.x.session, other.matchId).expect(404);
  });

  it('refuses links and blocked words, allows contact details, and checks length after trimming', async () => {
    const ctx = makeApp();
    const { x, matchId } = await matched(ctx, 'ada', 'bo');
    const link = await send(ctx.app, x.session, matchId, 'look at www.example.net').expect(400);
    expect(link.body.error).toMatchObject({ code: 'INVALID_TEXT', details: { field: 'body' } });
    await send(ctx.app, x.session, matchId, 'My number is 07700 900123').expect(201);
    const blank = await send(ctx.app, x.session, matchId, '    ').expect(400);
    expect(blank.body.error.code).toBe('VALIDATION_ERROR');
    await send(ctx.app, x.session, matchId, 'a'.repeat(1001)).expect(400);
  });

  it('stores a retried clientId once, and allows 10 in a row before the other replies', async () => {
    const ctx = makeApp();
    const { x, y, matchId } = await matched(ctx, 'ada', 'bo');
    const first = await send(ctx.app, x.session, matchId, 'One', 'client-retry-1').expect(201);
    const again = await send(ctx.app, x.session, matchId, 'One', 'client-retry-1').expect(201);
    expect(again.body.data.id).toBe(first.body.data.id);
    for (let i = 2; i <= 10; i++) await send(ctx.app, x.session, matchId, `Message ${i}`).expect(201);
    const limited = await send(ctx.app, x.session, matchId, 'Eleven').expect(429);
    expect(limited.body.error.code).toBe('MESSAGE_LIMIT');
    expect(await ctx.services.models.Message.countDocuments({ matchId })).toBe(10);
    await send(ctx.app, y.session, matchId, 'A reply').expect(201);
    await send(ctx.app, x.session, matchId, 'Eleven').expect(201);
  });

  it('polls with after, pages back with before, newest first', async () => {
    const ctx = makeApp();
    const { x, y, matchId } = await matched(ctx, 'ada', 'bo');
    const base = Date.UTC(2026, 0, 15, 9, 0);
    await ctx.services.models.Message.insertMany(
      Array.from({ length: 55 }, (_, i) => ({
        matchId,
        senderId: i % 2 ? x.id : y.id,
        body: `m${i}`,
        clientId: `seed-client-${i}`,
        createdAt: new Date(base + i * 1000),
      })),
    );
    const page1 = await read(ctx.app, x.session, matchId).expect(200);
    expect(items(page1)).toHaveLength(50);
    expect(items(page1)[0]!.body).toBe('m54');
    const page2 = await read(
      ctx.app,
      x.session,
      matchId,
      `?before=${page1.body.data.nextCursor as string}`,
    ).expect(200);
    expect(items(page2).map((m) => m.body)).toEqual(['m4', 'm3', 'm2', 'm1', 'm0']);
    expect(page2.body.data.nextCursor).toBeNull();

    const newest = items(page1)[0]!;
    expect(items(await read(ctx.app, x.session, matchId, `?after=${cursorOf(newest)}`).expect(200))).toEqual(
      [],
    );
    await send(ctx.app, y.session, matchId, 'New one').expect(201);
    await send(ctx.app, y.session, matchId, 'And another').expect(201);
    const polled = items(await read(ctx.app, x.session, matchId, `?after=${cursorOf(newest)}`).expect(200));
    expect(polled.map((m) => m.body)).toEqual(['And another', 'New one']);
    await read(ctx.app, x.session, matchId, '?after=nonsense').expect(400);
  });

  it('orders the list by activity, previews the latest message and tracks unread per member', async () => {
    const ctx = makeApp();
    const one = await matched(ctx, 'ada', 'bo');
    ctx.clock.set('2026-01-15T12:05:00Z'); // within the 15-minute access token
    const z = await member(ctx, 'cy');
    await like(ctx.app, one.x.session, z.id).expect(200);
    await like(ctx.app, z.session, one.x.id).expect(200);
    const list = async (s: Session) =>
      (await request(ctx.app).get('/api/v1/matches').set(bearer(s)).expect(200)).body.data.items as {
        matchId: string;
        profile: { displayName: string };
        lastMessage: { body: string; fromMe: boolean } | null;
        unread: boolean;
      }[];
    const unread = async (s: Session) =>
      (await request(ctx.app).get('/api/v1/matches/unread-count').set(bearer(s)).expect(200)).body.data
        .count as number;

    expect((await list(one.x.session)).map((m) => m.profile.displayName)).toEqual(['cy', 'bo']);
    ctx.clock.set('2026-01-15T12:10:00Z');
    await send(ctx.app, one.y.session, one.matchId, 'Hey ada').expect(201);

    const mine = await list(one.x.session);
    expect(mine.map((m) => m.profile.displayName)).toEqual(['bo', 'cy']);
    expect(mine[0]).toMatchObject({ lastMessage: { body: 'Hey ada', fromMe: false }, unread: true });
    expect(mine[1]).toMatchObject({ lastMessage: null, unread: false });
    expect(await unread(one.x.session)).toBe(1);
    expect((await list(one.y.session))[0]).toMatchObject({ lastMessage: { fromMe: true }, unread: false });
    expect(await unread(one.y.session)).toBe(0);

    await read(ctx.app, one.x.session, one.matchId).expect(200);
    expect(await unread(one.x.session)).toBe(0);
    expect((await list(one.x.session))[0]!.unread).toBe(false);
  });

  it('unmatch, block and account deletion delete the messages', async () => {
    const ctx = makeApp();
    const M = ctx.services.models.Message;
    const a = await matched(ctx, 'ada', 'bo');
    await send(ctx.app, a.x.session, a.matchId, 'Hi').expect(201);
    await request(ctx.app)
      .post(`/api/v1/matches/${a.matchId}/unmatch`)
      .set(bearer(a.y.session))
      .set(key())
      .expect(204);
    expect(await M.countDocuments({ matchId: a.matchId })).toBe(0);

    const b = await matched(ctx, 'cy', 'di');
    await send(ctx.app, b.x.session, b.matchId, 'Hi').expect(201);
    await request(ctx.app)
      .post('/api/v1/blocks')
      .set(bearer(b.y.session))
      .send({ targetId: b.x.id })
      .expect(201);
    expect(await M.countDocuments({ matchId: b.matchId })).toBe(0);

    const c = await matched(ctx, 'ed', 'fi');
    await send(ctx.app, c.x.session, c.matchId, 'Hi').expect(201);
    await send(ctx.app, c.y.session, c.matchId, 'Hello').expect(201);
    await ctx.services.models.User.updateOne({ _id: c.y.id }, { $set: { status: 'deleting' } });
    await ctx.services.users.processDeletion(c.y.id);
    expect(await M.countDocuments({ matchId: c.matchId })).toBe(0);
  });

  it('a reported message is kept with up to 10 before it; a message that is not theirs is refused', async () => {
    const ctx = makeApp();
    const { x, y, matchId } = await matched(ctx, 'ada', 'bo');
    for (let i = 0; i < 6; i++) {
      await send(ctx.app, x.session, matchId, `x${i}`).expect(201);
      await send(ctx.app, y.session, matchId, `y${i}`).expect(201);
    }
    const msgs = items(await read(ctx.app, x.session, matchId).expect(200));
    const mineId = msgs.find((m) => m.from === 'me')!.id;
    await request(ctx.app)
      .post('/api/v1/reports')
      .set(bearer(x.session))
      .send({ targetId: y.id, reason: 'harassment', messageId: mineId })
      .expect(404);
    const reported = msgs.find((m) => m.body === 'y5')!;
    await request(ctx.app)
      .post('/api/v1/reports')
      .set(bearer(x.session))
      .send({ targetId: y.id, reason: 'harassment', messageId: reported.id })
      .expect(201);
    const report = await ctx.services.models.Report.findOne({ reporterId: x.id }).lean<{
      evidence?: { messages?: { from: string; body: string }[] };
    }>();
    const kept = report?.evidence?.messages ?? [];
    expect(kept).toHaveLength(11);
    expect(kept[kept.length - 1]).toMatchObject({ from: 'reported', body: 'y5' });
    expect(kept[0]).toMatchObject({ from: 'reported', body: 'y0' });
    expect(await ctx.services.models.Message.countDocuments({ matchId })).toBe(0);
  });

  it('never logs message text', async () => {
    const ctx = makeApp();
    const { x, matchId } = await matched(ctx, 'ada', 'bo');
    await send(ctx.app, x.session, matchId, 'a very private sentence').expect(201);
    expect(ctx.logLines.join('\n')).not.toContain('a very private sentence');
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
