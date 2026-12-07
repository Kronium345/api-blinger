import { MongoMemoryReplSet } from 'mongodb-memory-server';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createApp } from '../../src/app.js';
import { createProviders, createServices } from '../../src/container.js';
import { createDatabase, type Database } from '../../src/database/mongo.js';
import { createModels, syncIndexes } from '../../src/database/models.js';
import { createMockPushProvider } from '../../src/integrations/expo/push.mock.js';
import { createMockRevenueCatProvider } from '../../src/integrations/revenuecat/revenuecat.mock.js';
import { fixedClock } from '../../src/lib/clock.js';
import { PUSH_TEXTS } from '../../src/modules/notifications/notification-texts.js';
import { captureLogger, testConfig } from '../helpers/test-app.js';

/**
 * Push notifications (plan 15) against a real MongoDB replica set with the recording push provider.
 * FICTIONAL data only.
 */
let replSet: MongoMemoryReplSet | undefined;
let database: Database;
let uri: string;

beforeAll(async () => {
  if (process.env.MONGODB_TEST_URI) {
    uri = process.env.MONGODB_TEST_URI.replace(/\/[^/?]*(\?|$)/, '/blinger_notifications_test$1');
  } else {
    replSet = await MongoMemoryReplSet.create({ replSet: { count: 1, storageEngine: 'wiredTiger' } });
    uri = replSet.getUri('blinger_notifications_test');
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

const START = '2026-01-15T12:00:00.000Z';

function makeApp() {
  const clock = fixedClock(START);
  const config = testConfig({ MONGODB_URI: uri });
  const { logger } = captureLogger();
  const revenueCat = createMockRevenueCatProvider('sandbox', clock);
  const push = createMockPushProvider();
  const providers = { ...createProviders(config, clock), revenueCat, push };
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
  return { app, clock, services, push };
}
type Ctx = ReturnType<typeof makeApp>;
type App = Ctx['app'];
interface Session {
  accessToken: string;
}
interface Member {
  session: Session;
  id: string;
  name: string;
}

const signInRaw = (app: App, name: string) =>
  request(app)
    .post('/api/v1/auth/google')
    .send({ idToken: `mock:google:${name}` });
async function signIn(app: App, name: string): Promise<Session> {
  return (await signInRaw(app, name).expect(200)).body.data as Session;
}
const bearer = (s: Session) => ({ Authorization: `Bearer ${s.accessToken}` });
let keyCounter = 0;
const key = () => ({ 'Idempotency-Key': `push-test-key-${++keyCounter}-abcdef` });

async function member(ctx: Ctx, name: string): Promise<Member> {
  const session = await signIn(ctx.app, name);
  const id = (await request(ctx.app).get('/api/v1/users/me').set(bearer(session)).expect(200)).body.data
    .id as string;
  await ctx.services.models.User.updateOne({ _id: id }, { $set: { status: 'active' } });
  await ctx.services.models.Profile.create([
    {
      _id: id,
      displayName: name,
      birthDate: new Date('1995-06-01T00:00:00Z'),
      areaLabel: 'Test Area',
      bio: 'A fictional test bio.',
      goals: ['long-term'],
      gender: 'woman',
      showMe: 'everyone',
      interests: ['Cooking'],
      customInterests: ['Kites'],
      isFixture: true,
    },
  ]);
  return { session, id, name };
}

async function matched(ctx: Ctx, x: Member, y: Member) {
  const like = (s: Session, targetId: string) =>
    request(ctx.app).post('/api/v1/likes').set(bearer(s)).set(key()).send({ targetId, action: 'like' });
  await like(x.session, y.id).expect(200);
  const res = await like(y.session, x.id).expect(200);
  return res.body.data.matchId as string;
}

const HOUR = 60 * 60 * 1000;
const TOKEN = (n: string) => `ExponentPushToken[${n}]`;
const register = (ctx: Ctx, m: Member, token: string) =>
  request(ctx.app)
    .put('/api/v1/notifications/device')
    .set(bearer(m.session))
    .send({ token, platform: 'android' })
    .expect(204);
// Signs in again first: the tests move the clock past the 15-minute access token.
const send = async (ctx: Ctx, m: Member, matchId: string, body = 'Hello there') =>
  request(ctx.app)
    .post(`/api/v1/matches/${matchId}/messages`)
    .set(bearer(await signIn(ctx.app, m.name)))
    .send({ body, clientId: `client-${++keyCounter}-abc` })
    .expect(201);
const drain = (ctx: Ctx) => ctx.services.worker.drain();
const advance = (ctx: Ctx, ms: number) => {
  ctx.clock.set(new Date(ctx.clock.now().getTime() + ms).toISOString());
};
const sentTo = (ctx: Ctx, token: string) => ctx.push.sent.filter((m) => m.to === token);
const texts = Object.values(PUSH_TEXTS).map((t) => `${t.title}|${t.body}`);

describe('push notifications', () => {
  it('a match pushes both members fixed, nameless text, once', async () => {
    const ctx = makeApp();
    const [a, b] = await Promise.all([member(ctx, 'Ada'), member(ctx, 'Bea')]);
    await register(ctx, a, TOKEN('a1'));
    await register(ctx, b, TOKEN('b1'));
    const matchId = await matched(ctx, a, b);
    await drain(ctx);
    for (const token of [TOKEN('a1'), TOKEN('b1')]) {
      expect(sentTo(ctx, token)).toEqual([
        expect.objectContaining({
          title: 'You have a new match',
          channelId: 'matches',
          data: { kind: 'match', matchId },
        }),
      ]);
    }
    for (const m of ctx.push.sent) {
      expect(texts).toContain(`${m.title}|${m.body}`);
      expect(JSON.stringify(m)).not.toMatch(/Ada|Bea/);
    }
  });

  it('messages: one push per match per 15 minutes, never the text, and the switch turns them off', async () => {
    const ctx = makeApp();
    const [a, b] = await Promise.all([member(ctx, 'Ada'), member(ctx, 'Bea')]);
    await register(ctx, b, TOKEN('b1'));
    const matchId = await matched(ctx, a, b);
    await drain(ctx);
    ctx.push.sent.length = 0;
    await send(ctx, a, matchId, 'Secret words');
    await send(ctx, a, matchId);
    await send(ctx, a, matchId);
    await drain(ctx);
    expect(sentTo(ctx, TOKEN('b1'))).toEqual([
      expect.objectContaining({ title: 'You have a new message', data: { kind: 'message', matchId } }),
    ]);
    expect(JSON.stringify(ctx.push.sent)).not.toContain('Secret');
    advance(ctx, 16 * 60_000);
    await send(ctx, a, matchId);
    await drain(ctx);
    expect(sentTo(ctx, TOKEN('b1'))).toHaveLength(2);

    const prefs = await request(ctx.app)
      .put('/api/v1/notifications/preferences')
      .set(bearer(await signIn(ctx.app, b.name)))
      .send({ messages: false })
      .expect(200);
    expect(prefs.body.data).toEqual({ matches: true, messages: false, reminders: true });
    advance(ctx, 16 * 60_000);
    await send(ctx, a, matchId);
    await drain(ctx);
    expect(sentTo(ctx, TOKEN('b1'))).toHaveLength(2);
  });

  it('reminder: 12 hours before a waiting match ends, only to whoever holds the turn', async () => {
    const ctx = makeApp();
    const [a, b] = await Promise.all([member(ctx, 'Ada'), member(ctx, 'Bea')]);
    await register(ctx, a, TOKEN('a1'));
    await register(ctx, b, TOKEN('b1'));
    const matchId = await matched(ctx, a, b);
    await drain(ctx);
    ctx.push.sent.length = 0;
    // Before the first message both hold the turn: due at 48 - 12 = 36 hours.
    advance(ctx, 35 * HOUR);
    await drain(ctx);
    expect(ctx.push.sent).toEqual([]);
    advance(ctx, 1 * HOUR + 60_000);
    await drain(ctx);
    expect(ctx.push.sent.map((m) => [m.to, m.title]).sort()).toEqual([
      [TOKEN('a1'), 'A match is waiting on you'],
      [TOKEN('b1'), 'A match is waiting on you'],
    ]);
    ctx.push.sent.length = 0;
    // Ada writes: the new deadline (96 hours) waits on Bea only, and the old reminders are gone.
    await send(ctx, a, matchId);
    await drain(ctx);
    advance(ctx, 84 * HOUR + 60_000);
    await drain(ctx);
    expect(sentTo(ctx, TOKEN('a1'))).toEqual([]);
    expect(sentTo(ctx, TOKEN('b1')).map((m) => m.title)).toEqual([
      'You have a new message',
      'A match is waiting on you',
    ]);
  });

  it('a reply before the reminder is due cancels it', async () => {
    const ctx = makeApp();
    const [a, b] = await Promise.all([member(ctx, 'Ada'), member(ctx, 'Bea')]);
    await register(ctx, a, TOKEN('a1'));
    const matchId = await matched(ctx, a, b);
    await drain(ctx);
    ctx.push.sent.length = 0;
    advance(ctx, 10 * HOUR);
    await send(ctx, a, matchId);
    advance(ctx, 30 * HOUR);
    await drain(ctx);
    // Ada wrote last, so nothing waits on her.
    expect(sentTo(ctx, TOKEN('a1'))).toEqual([]);
  });

  it('nothing for a blocked pair or an ended match', async () => {
    const ctx = makeApp();
    const [a, b] = await Promise.all([member(ctx, 'Ada'), member(ctx, 'Bea')]);
    await register(ctx, b, TOKEN('b1'));
    const matchId = await matched(ctx, a, b);
    await send(ctx, a, matchId);
    // Blocked before the worker runs: the queued pushes are dropped.
    await request(ctx.app).post('/api/v1/blocks').set(bearer(b.session)).send({ targetId: a.id }).expect(201);
    await drain(ctx);
    expect(ctx.push.sent).toEqual([]);
  });

  it('devices: a token moves to the last account, can be removed, and dead tokens are dropped', async () => {
    const ctx = makeApp();
    const [a, b, c] = await Promise.all([member(ctx, 'Ada'), member(ctx, 'Bea'), member(ctx, 'Cal')]);
    await register(ctx, a, TOKEN('shared'));
    await register(ctx, b, TOKEN('shared'));
    expect(await ctx.services.models.PushDevice.find({}, 'userId').lean()).toEqual([
      expect.objectContaining({ userId: b.id }),
    ]);
    // Someone else's token can't be removed by another account.
    await request(ctx.app)
      .delete('/api/v1/notifications/device')
      .set(bearer(a.session))
      .send({ token: TOKEN('shared') })
      .expect(204);
    expect(await ctx.services.models.PushDevice.countDocuments()).toBe(1);
    await request(ctx.app)
      .delete('/api/v1/notifications/device')
      .set(bearer(b.session))
      .send({ token: TOKEN('shared') })
      .expect(204);
    expect(await ctx.services.models.PushDevice.countDocuments()).toBe(0);
    await request(ctx.app)
      .put('/api/v1/notifications/device')
      .set(bearer(a.session))
      .send({ token: 'not-a-token', platform: 'android' })
      .expect(400);

    await register(ctx, c, TOKEN('dead'));
    ctx.push.unregistered.add(TOKEN('dead'));
    await matched(ctx, a, c);
    await drain(ctx);
    expect(await ctx.services.models.PushDevice.countDocuments({ userId: c.id })).toBe(0);
  });

  it('moderation: account notices reach suspended members; deletion removes devices and switches', async () => {
    const ctx = makeApp();
    const b = await member(ctx, 'Bea');
    await register(ctx, b, TOKEN('b1'));
    await request(ctx.app)
      .put('/api/v1/notifications/preferences')
      .set(bearer(b.session))
      .send({ matches: false })
      .expect(200);
    const { action } = await ctx.services.moderation.suspend(b.id, {
      days: 3,
      category: 'harassment',
      moderator: 'test',
    });
    await drain(ctx);
    expect(sentTo(ctx, TOKEN('b1'))).toEqual([
      expect.objectContaining({ title: 'There’s an update about your account', data: { kind: 'account' } }),
    ]);
    expect(JSON.stringify(ctx.push.sent)).not.toContain('harassment');
    await request(ctx.app)
      .post('/api/v1/moderation/appeals')
      .set(bearer(b.session))
      .send({ actionId: action._id, text: 'Please look again.' })
      .expect(201);
    const appealId = (await ctx.services.models.Appeal.findOne({}, '_id').lean<{ _id: string }>())!._id;
    await ctx.services.moderation.decideAppeal(appealId, {
      outcome: 'upheld',
      reply: 'We checked.',
      moderator: 'test',
    });
    await drain(ctx);
    expect(sentTo(ctx, TOKEN('b1'))).toHaveLength(2);

    await ctx.services.users.requestDeletion(b.id);
    await ctx.services.users.processDeletion(b.id);
    expect(await ctx.services.models.PushDevice.countDocuments()).toBe(0);
    expect(await ctx.services.models.NotificationPrefs.countDocuments()).toBe(0);
  });
});
