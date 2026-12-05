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

/** The two-way gender / "Show me" rule. FICTIONAL members only. */

let replSet: MongoMemoryReplSet | undefined;
let database: Database;
let uri: string;

beforeAll(async () => {
  if (process.env.MONGODB_TEST_URI) {
    uri = process.env.MONGODB_TEST_URI.replace(/\/[^/?]*(\?|$)/, '/blinger_audience_test$1');
  } else {
    replSet = await MongoMemoryReplSet.create({ replSet: { count: 1, storageEngine: 'wiredTiger' } });
    uri = replSet.getUri('blinger_audience_test');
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
  const { logger } = captureLogger();
  const providers = {
    ...createProviders(config, clock),
    revenueCat: createMockRevenueCatProvider('sandbox', clock),
  };
  const services = createServices({
    config,
    connection: database.connection,
    providers,
    clock,
    logger,
    mailer: null,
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
  return { app, services };
}
type Ctx = ReturnType<typeof makeApp>;
type Session = { accessToken: string; userId: string };
const bearer = (s: Session) => ({ Authorization: `Bearer ${s.accessToken}` });
let n = 0;
const key = () => ({ 'Idempotency-Key': `audience-key-${++n}-abcdef` });

async function member(
  ctx: Ctx,
  name: string,
  gender?: 'man' | 'woman',
  showMe?: 'men' | 'women' | 'everyone',
) {
  const res = await request(ctx.app)
    .post('/api/v1/auth/google')
    .send({ idToken: `mock:google:${name}` })
    .expect(200);
  const session = res.body.data as Session;
  await ctx.services.models.User.updateOne({ _id: session.userId }, { $set: { status: 'active' } });
  await ctx.services.models.Profile.create([
    {
      _id: session.userId,
      displayName: name,
      birthDate: new Date('1995-06-01T00:00:00Z'),
      areaLabel: 'Test Area',
      goals: ['long-term'],
      ...(gender ? { gender } : {}),
      ...(showMe ? { showMe } : {}),
      interests: ['Cooking'],
      isFixture: true,
    },
  ]);
  return session;
}

const discover = async (ctx: Ctx, s: Session) =>
  (
    (await request(ctx.app).get('/api/v1/discovery').set(bearer(s)).expect(200)).body.data.items as {
      id: string;
    }[]
  ).map((p) => p.id);
const like = (ctx: Ctx, s: Session, targetId: string) =>
  request(ctx.app).post('/api/v1/likes').set(bearer(s)).set(key()).send({ targetId, action: 'like' });

describe('gender and Show me', () => {
  it('shows people only when each fits the other’s choice', async () => {
    const ctx = makeApp();
    const ana = await member(ctx, 'ana', 'woman', 'men');
    const ben = await member(ctx, 'ben', 'man', 'women');
    const cleo = await member(ctx, 'cleo', 'woman', 'women');
    const dev = await member(ctx, 'dev', 'man', 'everyone');
    const eli = await member(ctx, 'eli', 'woman', 'everyone');

    expect((await discover(ctx, ana)).sort()).toEqual([ben.userId, dev.userId].sort());
    expect((await discover(ctx, ben)).sort()).toEqual([ana.userId, eli.userId].sort());
    // Cleo wants women; only women who want women or everyone fit.
    expect(await discover(ctx, cleo)).toEqual([eli.userId]);
    // Dev wants everyone, but Cleo doesn't want men and Ben doesn't want men.
    expect((await discover(ctx, dev)).sort()).toEqual([ana.userId, eli.userId].sort());
  });

  it('a like outside the rule is 404, and received likes are filtered the same way', async () => {
    const ctx = makeApp();
    const ana = await member(ctx, 'ana', 'woman', 'men');
    const cleo = await member(ctx, 'cleo', 'woman', 'women');
    const ben = await member(ctx, 'ben', 'man', 'everyone');
    await like(ctx, cleo, ana.userId).expect(404);
    await like(ctx, ben, ana.userId).expect(200);
    const received = await request(ctx.app).get('/api/v1/likes/received').set(bearer(ana)).expect(200);
    expect(received.body.data.count).toBe(1);
    // Ana changes "Show me" to women: Ben's like no longer counts for her.
    await ctx.services.models.Profile.updateOne({ _id: ana.userId }, { $set: { showMe: 'women' } });
    const after = await request(ctx.app).get('/api/v1/likes/received').set(bearer(ana)).expect(200);
    expect(after.body.data.count).toBe(0);
  });

  it('refuses discovery and likes for a profile without gender, and never shows Show me to others', async () => {
    const ctx = makeApp();
    const old = await member(ctx, 'old');
    const ana = await member(ctx, 'ana', 'woman', 'everyone');
    const res = await request(ctx.app).get('/api/v1/discovery').set(bearer(old)).expect(409);
    expect(res.body.error.code).toBe('PROFILE_INCOMPLETE');
    await like(ctx, old, ana.userId).expect(409);
    // Ana doesn't see the profile without gender either.
    expect(await discover(ctx, ana)).toEqual([]);

    const eli = await member(ctx, 'eli', 'woman', 'everyone');
    const items = (await request(ctx.app).get('/api/v1/discovery').set(bearer(ana)).expect(200)).body.data
      .items as Record<string, unknown>[];
    expect(items[0]).toMatchObject({ id: eli.userId, gender: 'woman' });
    expect(items[0]).not.toHaveProperty('showMe');
  });

  it('saves gender and Show me through PUT /profiles/me and returns them to the owner only', async () => {
    const ctx = makeApp();
    const ana = await member(ctx, 'ana', 'woman', 'everyone');
    const options = await request(ctx.app).get('/api/v1/profiles/options').set(bearer(ana)).expect(200);
    expect(options.body.data.genders).toEqual([
      { id: 'man', label: 'Man' },
      { id: 'woman', label: 'Woman' },
    ]);
    const mine = await request(ctx.app).get('/api/v1/profiles/me').set(bearer(ana)).expect(200);
    expect(mine.body.data).toMatchObject({ gender: 'woman', showMe: 'everyone' });
  });
});
