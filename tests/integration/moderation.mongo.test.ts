import { Types } from 'mongoose';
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
 * Moderation and appeals (plan 14) against a real MongoDB replica set. FICTIONAL data only: `mock:`
 * identity tokens and invented profiles. Moderator actions call the service, as `npm run mod` does.
 */
let replSet: MongoMemoryReplSet | undefined;
let database: Database;
let uri: string;

beforeAll(async () => {
  if (process.env.MONGODB_TEST_URI) {
    uri = process.env.MONGODB_TEST_URI.replace(/\/[^/?]*(\?|$)/, '/blinger_moderation_test$1');
  } else {
    replSet = await MongoMemoryReplSet.create({ replSet: { count: 1, storageEngine: 'wiredTiger' } });
    uri = replSet.getUri('blinger_moderation_test');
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
const DAY = 24 * 60 * 60 * 1000;
const at = (days: number) => new Date(Date.parse(START) + days * DAY).toISOString();

function makeApp() {
  const clock = fixedClock(START);
  const config = testConfig({ MONGODB_URI: uri });
  const { logger } = captureLogger();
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
  return { app, clock, services };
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
const key = () => ({ 'Idempotency-Key': `mod-test-key-${++keyCounter}-abcdef` });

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

const report = (ctx: Ctx, from: Member, target: Member, reason: string) =>
  request(ctx.app)
    .post('/api/v1/reports')
    .set(bearer(from.session))
    .send({ targetId: target.id, reason })
    .expect(201);

const me = async (ctx: Ctx, m: Member) =>
  (await request(ctx.app).get('/api/v1/moderation/me').set(bearer(m.session)).expect(200)).body.data as {
    state: string;
    action: {
      id: string;
      kind: string;
      category: string;
      endsAt: string | null;
      appeal: { status: string; reply: string | null } | null;
    } | null;
    notices: {
      id: string;
      kind: string;
      category: string;
      part: string | null;
      appeal: { status: string; reply: string | null } | null;
    }[];
  };

const appeal = (ctx: Ctx, m: Member, actionId: string, text = 'I think this was a mistake.') =>
  request(ctx.app).post('/api/v1/moderation/appeals').set(bearer(m.session)).send({ actionId, text });

const AS = 'test-moderator';

describe('queue', () => {
  it('groups reports per member and orders underage, appeals, serious, other', async () => {
    const ctx = makeApp();
    const a = await member(ctx, 'Ada');
    const b = await member(ctx, 'Bea');
    const c = await member(ctx, 'Cal');
    const d = await member(ctx, 'Dee');
    const e = await member(ctx, 'Eve');
    await report(ctx, a, b, 'other');
    ctx.clock.set(at(0.01));
    await report(ctx, c, b, 'fake-profile');
    await report(ctx, a, d, 'harassment');
    await report(ctx, a, e, 'underage');
    const queue = await ctx.services.moderation.queue();
    expect(queue.map((q) => [q.group, q.id])).toEqual([
      ['underage', e.id],
      ['serious', d.id],
      ['report', b.id],
    ]);
    expect(queue[2]?.summary).toBe('2 reports: other, fake-profile');
  });
});

describe('member-facing actions', () => {
  it('warn: the notice shows once, closes the reports, and can be appealed', async () => {
    const ctx = makeApp();
    const [a, b] = await Promise.all([member(ctx, 'Ada'), member(ctx, 'Bea')]);
    await report(ctx, a, b, 'harassment');
    const action = await ctx.services.moderation.warn(b.id, { category: 'harassment', moderator: AS });
    expect(action.reportIds).toHaveLength(1);
    expect(await ctx.services.models.Report.countDocuments({ status: 'open' })).toBe(0);
    const view = await me(ctx, b);
    expect(view.state).toBe('ok');
    expect(view.notices).toEqual([
      expect.objectContaining({ id: action._id, kind: 'warning', category: 'harassment', appeal: null }),
    ]);
    // Never who reported or the moderator.
    expect(JSON.stringify(view)).not.toContain(a.id);
    expect(JSON.stringify(view)).not.toContain(AS);
    await appeal(ctx, b, action._id).expect(201);
    expect((await appeal(ctx, b, action._id).expect(409)).body.error.code).toBe('APPEAL_EXISTS');
    await request(ctx.app)
      .post(`/api/v1/moderation/me/notices/${action._id}/seen`)
      .set(bearer(b.session))
      .expect(204);
    expect((await me(ctx, b)).notices).toEqual([]);
  });

  it('remove: hides a photo or clears the bio, and an overturned photo removal shows it again', async () => {
    const ctx = makeApp();
    const b = await member(ctx, 'Bea');
    const photo = (position: number) => ({
      ownerId: b.id,
      position,
      fullFileId: new Types.ObjectId(),
      thumbFileId: new Types.ObjectId(),
      width: 1600,
      height: 1600,
      bytes: 1000,
      status: 'visible' as const,
      faceCheck: 'solo' as const,
    });
    await ctx.services.models.Photo.insertMany([photo(0), photo(1)]);
    const [p1, p2] = await ctx.services.models.Photo.find({ ownerId: b.id })
      .sort({ position: 1 })
      .lean<{ _id: string }[]>();
    if (!p1 || !p2) throw new Error('photos not stored');
    const removal = await ctx.services.moderation.remove(b.id, {
      part: 'photo',
      photoId: p1._id,
      category: 'inappropriate-content',
      moderator: AS,
    });
    const after = await ctx.services.models.Photo.find({ ownerId: b.id }).sort({ position: 1 }).lean();
    expect(after.find((p) => p._id === p1._id)?.status).toBe('hidden');
    expect(after.find((p) => p._id === p2._id)?.position).toBe(0);
    expect((await me(ctx, b)).notices[0]).toEqual(
      expect.objectContaining({ kind: 'removed', part: 'photo' }),
    );

    await ctx.services.moderation.remove(b.id, { part: 'bio', category: 'other', moderator: AS });
    expect((await ctx.services.models.Profile.findById(b.id).lean())?.bio).toBe('');

    const { appealId } = (await appeal(ctx, b, removal._id).expect(201)).body.data as { appealId: string };
    const decided = await ctx.services.moderation.decideAppeal(appealId, {
      outcome: 'overturned',
      reply: 'Our mistake.',
      moderator: AS,
    });
    expect(decided.restored).toBe('photo shown again');
    expect((await ctx.services.models.Photo.findById(p1._id).lean())?.status).toBe('visible');
    const outcome = (await me(ctx, b)).notices.find((n) => n.kind === 'appeal-outcome');
    expect(outcome?.appeal).toEqual({ status: 'overturned', reply: 'Our mistake.' });
  });

  it('suspend: hidden, matches end, only the account and moderation routes answer, lifts at its end', async () => {
    const ctx = makeApp();
    const [a, b, c] = await Promise.all([member(ctx, 'Ada'), member(ctx, 'Bea'), member(ctx, 'Cal')]);
    const matchId = await matched(ctx, a, b);
    await report(ctx, c, b, 'scam');
    const { action, matchesEnded } = await ctx.services.moderation.suspend(b.id, {
      days: 3,
      category: 'scam',
      moderator: AS,
    });
    expect(matchesEnded).toBe(1);
    await request(ctx.app).get(`/api/v1/matches/${matchId}`).set(bearer(a.session)).expect(404);
    expect((await ctx.services.models.Profile.findById(b.id).lean())?.visible).toBe(false);

    // The suspended member can still sign in and reach their account, moderation state and appeals.
    b.session = await signIn(ctx.app, 'Bea');
    expect(
      (await request(ctx.app).get('/api/v1/users/me').set(bearer(b.session)).expect(200)).body.data.status,
    ).toBe('suspended');
    const view = await me(ctx, b);
    expect(view).toEqual(expect.objectContaining({ state: 'suspended' }));
    expect(view.action).toEqual(
      expect.objectContaining({
        id: action._id,
        kind: 'suspend',
        category: 'scam',
        endsAt: at(3),
        appeal: null,
      }),
    );
    expect(
      (await request(ctx.app).get('/api/v1/matches').set(bearer(b.session)).expect(403)).body.error.code,
    ).toBe('ACCOUNT_DISABLED');
    await request(ctx.app).get('/api/v1/discovery').set(bearer(b.session)).expect(403);
    await appeal(ctx, b, action._id).expect(201);

    // Three days later it lifts itself on the next request; the ended match doesn't come back.
    ctx.clock.set(at(3));
    b.session = await signIn(ctx.app, 'Bea');
    expect(
      (await request(ctx.app).get('/api/v1/users/me').set(bearer(b.session)).expect(200)).body.data.status,
    ).toBe('active');
    expect((await ctx.services.models.Profile.findById(b.id).lean())?.visible).toBe(true);
    expect((await me(ctx, b)).state).toBe('ok');
    expect(await ctx.services.models.Match.countDocuments({ endedAt: null })).toBe(0);
  });

  it('appeals: uphold keeps an indefinite suspension, overturn restores it', async () => {
    const ctx = makeApp();
    const b = await member(ctx, 'Bea');
    const { action } = await ctx.services.moderation.suspend(b.id, {
      days: null,
      category: 'other',
      moderator: AS,
    });
    const { appealId } = (await appeal(ctx, b, action._id).expect(201)).body.data as { appealId: string };
    expect((await me(ctx, b)).action?.appeal).toEqual({ status: 'open', reply: null });
    await ctx.services.moderation.decideAppeal(appealId, {
      outcome: 'upheld',
      reply: 'The decision stands.',
      moderator: AS,
    });
    expect((await me(ctx, b)).state).toBe('suspended');

    const second = await ctx.services.moderation.suspend(b.id, {
      days: null,
      category: 'other',
      moderator: AS,
    });
    const again = (await appeal(ctx, b, second.action._id).expect(201)).body.data as { appealId: string };
    await ctx.services.moderation.decideAppeal(again.appealId, {
      outcome: 'overturned',
      reply: 'Sorry.',
      moderator: AS,
    });
    const view = await me(ctx, b);
    expect(view.state).toBe('ok');
    expect(
      view.notices
        .filter((n) => n.kind === 'appeal-outcome')
        .map((n) => n.appeal?.status)
        .sort(),
    ).toEqual(['overturned', 'upheld']);
  });

  it('a ghosting flag is closed by an action on it', async () => {
    const ctx = makeApp();
    const b = await member(ctx, 'Bea');
    await ctx.services.models.GhostingReview.create([
      { _id: b.id, flaggedAt: new Date(START), lapses: 12, lastLapseAt: new Date(START) },
    ]);
    expect((await ctx.services.moderation.queue()).map((q) => q.group)).toEqual(['ghosting']);
    await ctx.services.moderation.suspend(b.id, { days: 7, category: 'ghosting', moderator: AS });
    expect(await ctx.services.models.GhostingReview.countDocuments()).toBe(0);
  });
});

describe('bans', () => {
  it('waits 14 days, then deletes the account and blocks the identity; records survive', async () => {
    const ctx = makeApp();
    const b = await member(ctx, 'Bea');
    const { action, finalized } = await ctx.services.moderation.ban(b.id, {
      now: false,
      category: 'scam',
      moderator: AS,
    });
    expect(finalized).toBe(false);
    expect((await me(ctx, b)).state).toBe('removal-pending');
    expect((await me(ctx, b)).action?.endsAt).toBe(at(14));
    expect(await ctx.services.moderation.finalizeBans()).toEqual({ finalized: 0, waitingOnAppeal: 0 });

    ctx.clock.set(at(14));
    expect(await ctx.services.moderation.finalizeBans()).toEqual({ finalized: 1, waitingOnAppeal: 0 });
    expect((await ctx.services.models.User.findById(b.id).lean())?.status).toBe('deleted');
    // The sign-in identity and the verified email the (mock) provider gave.
    expect(await ctx.services.models.BannedIdentity.countDocuments({ actionId: action._id })).toBe(2);
    expect((await signInRaw(ctx.app, 'Bea').expect(403)).body.error.code).toBe('ACCOUNT_DISABLED');
    // Safety records outlive the account.
    expect(await ctx.services.models.ModerationAction.countDocuments({ memberId: b.id })).toBe(1);
  });

  it('an open appeal holds the ban; an email appeal overturned after --now lets them sign up again', async () => {
    const ctx = makeApp();
    const b = await member(ctx, 'Bea');
    const pending = await ctx.services.moderation.ban(b.id, { now: false, category: 'other', moderator: AS });
    await appeal(ctx, b, pending.action._id).expect(201);
    ctx.clock.set(at(15));
    expect(await ctx.services.moderation.finalizeBans()).toEqual({ finalized: 0, waitingOnAppeal: 1 });

    const c = await member(ctx, 'Cal');
    const now = await ctx.services.moderation.ban(c.id, { now: true, category: 'harassment', moderator: AS });
    expect(now.finalized).toBe(true);
    await signInRaw(ctx.app, 'Cal').expect(403);
    const logged = await ctx.services.moderation.logEmailAppeal({
      memberId: c.id,
      actionId: now.action._id,
      text: 'Please review.',
    });
    const decided = await ctx.services.moderation.decideAppeal(logged.appealId, {
      outcome: 'overturned',
      reply: 'Reversed.',
      moderator: AS,
    });
    expect(decided.restored).toContain('ban hashes removed');
    await signInRaw(ctx.app, 'Cal').expect(200);
  });
});
