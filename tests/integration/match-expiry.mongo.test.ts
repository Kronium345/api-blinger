import { MongoMemoryReplSet } from 'mongodb-memory-server';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createApp } from '../../src/app.js';
import { createProviders, createServices } from '../../src/container.js';
import { createDatabase, type Database } from '../../src/database/mongo.js';
import { createModels, syncIndexes } from '../../src/database/models.js';
import { createMockRevenueCatProvider } from '../../src/integrations/revenuecat/revenuecat.mock.js';
import { fixedClock } from '../../src/lib/clock.js';
import { captureLogger, testConfig } from '../helpers/test-app.js';

/**
 * Match expiry, the unanswered-match cap, Close kindly and the ghosting ladder (plan 13) against a
 * real MongoDB replica set. FICTIONAL data only: `mock:` identity tokens and invented profiles.
 */
let replSet: MongoMemoryReplSet | undefined;
let database: Database;
let uri: string;

beforeAll(async () => {
  if (process.env.MONGODB_TEST_URI) {
    uri = process.env.MONGODB_TEST_URI.replace(/\/[^/?]*(\?|$)/, '/blinger_expiry_test$1');
  } else {
    replSet = await MongoMemoryReplSet.create({ replSet: { count: 1, storageEngine: 'wiredTiger' } });
    uri = replSet.getUri('blinger_expiry_test');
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
  return makeAppWith({});
}

function makeAppWith(env: Record<string, string>) {
  const clock = fixedClock('2026-01-15T12:00:00.000Z');
  const config = testConfig({ MONGODB_URI: uri, ...env });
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

type App = ReturnType<typeof makeAppWith>['app'];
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
  return { session, id, name };
}

/** New sessions at the current test clock (access tokens last 15 minutes). */
async function refresh(app: App, ...members: { session: Session; name: string }[]) {
  for (const m of members) m.session = await signIn(app, m.name);
}

const like = (app: App, s: Session, targetId: string, action: 'like' | 'pass' = 'like') =>
  request(app).post('/api/v1/likes').set(bearer(s)).set(key()).send({ targetId, action });

const HOUR = 60 * 60 * 1000;
const START = Date.parse('2026-01-15T12:00:00.000Z');
const at = (hours: number) => new Date(START + hours * HOUR).toISOString();

type Member = { session: Session; id: string; name: string };
async function matched(ctx: ReturnType<typeof makeApp>, x: Member, y: Member) {
  await like(ctx.app, x.session, y.id).expect(200);
  const res = await like(ctx.app, y.session, x.id).expect(200);
  return res.body.data.matchId as string;
}
let clientCounter = 0;
const send = (app: App, s: Session, matchId: string, body = 'Hello') =>
  request(app)
    .post(`/api/v1/matches/${matchId}/messages`)
    .set(bearer(s))
    .send({ body, clientId: `client-${++clientCounter}-abc` });
const list = async (app: App, s: Session) =>
  (await request(app).get('/api/v1/matches').set(bearer(s)).expect(200)).body.data as {
    items: { matchId: string; expiresAt: string; turn: string }[];
    closedNotices: { id: string; closedAt: string }[];
  };
const habits = async (app: App, s: Session) =>
  (await request(app).get('/api/v1/matches/habits').set(bearer(s)).expect(200)).body.data as {
    waiting: number;
    cap: number;
    lapses30d: number;
    level: number;
    likesPausedUntil: string | null;
  };

describe('match expiry', () => {
  it('a match with no messages ends for both after 48 hours, with a lapse for each', async () => {
    const ctx = makeApp();
    const x = await member(ctx, 'ada');
    const y = await member(ctx, 'bo');
    const matchId = await matched(ctx, x, y);
    const first = await list(ctx.app, x.session);
    expect(first.items).toMatchObject([{ matchId, turn: 'either', expiresAt: at(48) }]);

    ctx.clock.set(at(47.9));
    await refresh(ctx.app, x, y);
    expect((await list(ctx.app, y.session)).items).toHaveLength(1);
    ctx.clock.set(at(48));
    await refresh(ctx.app, x, y);
    expect((await list(ctx.app, y.session)).items).toHaveLength(0);
    expect((await list(ctx.app, x.session)).items).toHaveLength(0);
    await request(ctx.app).get(`/api/v1/matches/${matchId}`).set(bearer(x.session)).expect(404);

    const ended = await ctx.services.models.Match.findById(matchId).lean<{ endedReason: string }>();
    expect(ended?.endedReason).toBe('expired');
    const lapses = await ctx.services.models.MatchLapse.find({}).lean<
      { memberId: string; kind: string; at: Date }[]
    >();
    expect(lapses.map((l) => l.memberId).sort()).toEqual([x.id, y.id].sort());
    expect(lapses.every((l) => l.kind === 'no-first-message' && l.at.toISOString() === at(48))).toBe(true);
    // Both likes stay: neither shows up in Discover again.
    expect(await ctx.services.models.Decision.countDocuments({ action: 'like' })).toBe(2);
  });

  it('with messages, it ends 96 hours after the last one; only the member who did not reply gets a lapse', async () => {
    const ctx = makeApp();
    const x = await member(ctx, 'ada');
    const y = await member(ctx, 'bo');
    const matchId = await matched(ctx, x, y);
    ctx.clock.set(at(10));
    await refresh(ctx.app, x, y);
    await send(ctx.app, x.session, matchId).expect(201);
    await request(ctx.app)
      .put(`/api/v1/matches/${matchId}/icebreaker`)
      .set(bearer(x.session))
      .set(key())
      .send({ answer: 'Tea' })
      .expect(200);
    expect((await list(ctx.app, x.session)).items[0]).toMatchObject({ turn: 'theirs', expiresAt: at(106) });
    expect((await list(ctx.app, y.session)).items[0]).toMatchObject({ turn: 'mine', expiresAt: at(106) });

    ctx.clock.set(at(106));
    await refresh(ctx.app, x, y);
    // Reading the chat ends it too: the same 404 as any ended match.
    await request(ctx.app).get(`/api/v1/matches/${matchId}/messages`).set(bearer(y.session)).expect(404);
    await send(ctx.app, y.session, matchId, 'Sorry, late!').expect(404);
    expect(await ctx.services.models.Message.countDocuments({ matchId })).toBe(0);
    expect(await ctx.services.models.IcebreakerResponse.countDocuments({ matchId })).toBe(0);
    const lapses = await ctx.services.models.MatchLapse.find({}).lean<{ memberId: string; kind: string }[]>();
    expect(lapses).toEqual([expect.objectContaining({ memberId: y.id, kind: 'no-reply' })]);
  });

  it('a reply in time keeps it going; deadlines respect MATCH_EXPIRY_STARTS_AT', async () => {
    const ctx = makeApp();
    const x = await member(ctx, 'ada');
    const y = await member(ctx, 'bo');
    const matchId = await matched(ctx, x, y);
    ctx.clock.set(at(47));
    await refresh(ctx.app, x, y);
    await send(ctx.app, y.session, matchId).expect(201);
    ctx.clock.set(at(140));
    await refresh(ctx.app, x, y);
    expect((await list(ctx.app, x.session)).items[0]).toMatchObject({ turn: 'mine', expiresAt: at(143) });

    const later = makeAppWith({ MATCH_EXPIRY_STARTS_AT: at(200) });
    later.clock.set(at(150));
    await refresh(later.app, x);
    // Same database: under the rollout grace, the deadline counts from the start time instead.
    expect((await list(later.app, x.session)).items[0]).toMatchObject({ expiresAt: at(296) });
  });

  it('unmatch, Close kindly and blocks never record a lapse; the sweep ends what nobody opened', async () => {
    const ctx = makeApp();
    const [a, b, c, d, e] = await Promise.all(['ada', 'bo', 'cy', 'di', 'ed'].map((n) => member(ctx, n)));
    const m1 = await matched(ctx, a!, b!);
    const m2 = await matched(ctx, c!, d!);
    await matched(ctx, d!, e!);
    await request(ctx.app)
      .post(`/api/v1/matches/${m1}/unmatch`)
      .set(bearer(a!.session))
      .set(key())
      .expect(204);
    await request(ctx.app).post(`/api/v1/matches/${m2}/close`).set(bearer(c!.session)).set(key()).expect(204);
    // Close kindly: the other member sees a notice (no name or photo) for 24 hours; the closer sees nothing.
    expect((await list(ctx.app, d!.session)).closedNotices).toEqual([{ id: m2, closedAt: at(0) }]);
    expect((await list(ctx.app, c!.session)).closedNotices).toEqual([]);
    ctx.clock.set(at(25));
    await refresh(ctx.app, d!);
    expect((await list(ctx.app, d!.session)).closedNotices).toEqual([]);

    ctx.clock.set(at(49));
    const swept = await ctx.services.expiry.expireAll();
    expect(swept).toEqual({ ended: 1 });
    const lapses = await ctx.services.models.MatchLapse.find({}).lean<{ memberId: string }[]>();
    expect(lapses.map((l) => l.memberId).sort()).toEqual([d!.id, e!.id].sort());
    expect(await ctx.services.expiry.expireAll()).toEqual({ ended: 0 });
  });
});

describe('unanswered-match cap and the ghosting ladder', () => {
  it('refuses likes at 3 matches waiting on you, never passes; replying frees a slot; no quota is used', async () => {
    const ctx = makeApp();
    const me = await member(ctx, 'ada');
    const others = await Promise.all(['bo', 'cy', 'di', 'ed', 'fi'].map((n) => member(ctx, n)));
    const matchIds: string[] = [];
    for (const o of others.slice(0, 3)) matchIds.push(await matched(ctx, me, o));
    expect(await habits(ctx.app, me.session)).toMatchObject({ waiting: 3, cap: 3, level: 0 });

    const refused = await like(ctx.app, me.session, others[3]!.id).expect(409);
    expect(refused.body.error).toMatchObject({ code: 'REPLY_FIRST', details: { waiting: 3, cap: 3 } });
    await like(ctx.app, me.session, others[3]!.id, 'pass').expect(200);
    // The three likes that made the matches count; the refused one doesn't.
    const usage = (await request(ctx.app).get('/api/v1/usage/me').set(bearer(me.session)).expect(200)).body
      .data;
    expect(usage.quotas.likes.daily.used).toBe(3);

    // The cap counts matches waiting on *you*: once you've written, it's their turn.
    await send(ctx.app, me.session, matchIds[0]!).expect(201);
    expect((await habits(ctx.app, me.session)).waiting).toBe(2);
    await like(ctx.app, me.session, others[4]!.id).expect(200);
  });

  it('5 lapses lower the cap, 7 pause likes a day, 10 a week, 12 flag the member for review', async () => {
    const ctx = makeApp();
    const me = await member(ctx, 'ada');
    const target = await member(ctx, 'zed');
    const lapse = (n: number, hoursAgo = 1) =>
      ctx.services.models.MatchLapse.insertMany(
        Array.from({ length: n }, () => ({ memberId: me.id, kind: 'no-reply', at: at(-hoursAgo) })),
      );

    await lapse(3);
    expect(await habits(ctx.app, me.session)).toMatchObject({ level: 1, cap: 3, lapses30d: 3 });
    await lapse(2);
    expect(await habits(ctx.app, me.session)).toMatchObject({ level: 2, cap: 2 });
    await lapse(2);
    const paused = await habits(ctx.app, me.session);
    expect(paused).toMatchObject({ level: 3, likesPausedUntil: at(23) });
    const refused = await like(ctx.app, me.session, target.id).expect(429);
    expect(refused.body.error).toMatchObject({ code: 'LIKES_PAUSED', details: { until: at(23), lapses: 7 } });
    await like(ctx.app, me.session, target.id, 'pass').expect(200);

    await lapse(3);
    expect(await habits(ctx.app, me.session)).toMatchObject({ level: 4, likesPausedUntil: at(7 * 24 - 1) });

    // Lapses older than 30 days don't count.
    await ctx.services.models.MatchLapse.insertMany(
      Array.from({ length: 5 }, () => ({ memberId: me.id, kind: 'no-reply', at: at(-31 * 24) })),
    );
    expect((await habits(ctx.app, me.session)).lapses30d).toBe(10);

    // The review flag is set when a match expires and the member reaches 12.
    await lapse(1);
    // Likes are paused for `me`, so the match is written directly: made 60 hours ago, never messaged.
    const x = await member(ctx, 'bo');
    const [userA, userB] = [me.id, x.id].sort() as [string, string];
    await ctx.services.models.Match.collection.insertOne({
      _id: 'match-lapsed' as never,
      userA,
      userB,
      createdAt: new Date(at(-60)),
      updatedAt: new Date(at(-60)),
      lastActivityAt: new Date(at(-60)),
    });
    expect(await ctx.services.expiry.expireAll()).toEqual({ ended: 1 });
    expect((await habits(ctx.app, me.session)).level).toBe(5);
    expect(await ctx.services.models.GhostingReview.findById(me.id).lean()).toMatchObject({ lapses: 12 });
    // Chat and existing matches are never limited by the ladder: only likes.
  });

  it('habits are only ever about the caller', async () => {
    const ctx = makeApp();
    const x = await member(ctx, 'ada');
    const y = await member(ctx, 'bo');
    await ctx.services.models.MatchLapse.insertMany([{ memberId: y.id, kind: 'no-reply', at: at(-1) }]);
    expect((await habits(ctx.app, x.session)).lapses30d).toBe(0);
    expect((await habits(ctx.app, y.session)).lapses30d).toBe(1);
  });
});

describe('rollout grace (recorded by the server, no env value needed)', () => {
  const oldMatch = {
    _id: 'm-old',
    userA: 'a',
    userB: 'b',
    createdAt: new Date('2026-01-01T00:00:00.000Z'),
    lastActivityAt: new Date('2026-01-01T00:00:00.000Z'),
    lastMessage: null,
  };

  it('records the first start once, keeps it on later starts, and gives old matches the full time', async () => {
    const first = makeApp();
    const recorded = await first.services.expiry.start();
    expect(recorded.toISOString()).toBe('2026-01-15T12:00:00.000Z');
    // A match made two weeks earlier gets 48 hours from the rollout, not from when it was made.
    expect(first.services.expiry.deadlineOf(oldMatch).toISOString()).toBe('2026-01-17T12:00:00.000Z');

    const later = makeApp();
    later.clock.set('2026-03-01T00:00:00.000Z');
    expect((await later.services.expiry.start()).toISOString()).toBe('2026-01-15T12:00:00.000Z');
    expect(await later.services.models.AppSetting.countDocuments()).toBe(1);
  });

  it('uses MATCH_EXPIRY_STARTS_AT instead when it is set, and stores nothing', async () => {
    const ctx = makeAppWith({ MATCH_EXPIRY_STARTS_AT: '2026-02-01T00:00:00Z' });
    expect((await ctx.services.expiry.start()).toISOString()).toBe('2026-02-01T00:00:00.000Z');
    expect(await ctx.services.models.AppSetting.countDocuments()).toBe(0);
  });

  it('gives no grace when start() never ran (tests, scripts that skip it)', () => {
    const ctx = makeApp();
    expect(ctx.services.expiry.deadlineOf(oldMatch).toISOString()).toBe('2026-01-03T00:00:00.000Z');
  });
});
