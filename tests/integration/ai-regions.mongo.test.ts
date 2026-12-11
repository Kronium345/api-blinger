import { MongoMemoryReplSet } from 'mongodb-memory-server';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createApp } from '../../src/app.js';
import { createProviders, createServices } from '../../src/container.js';
import { createDatabase, type Database } from '../../src/database/mongo.js';
import { createModels, syncIndexes } from '../../src/database/models.js';
import { createFixedCountryResolver } from '../../src/integrations/geoip/geoip.provider.js';
import { createMockAiProvider } from '../../src/integrations/openai/ai.mock.js';
import { fixedClock } from '../../src/lib/clock.js';
import { captureLogger, testConfig } from '../helpers/test-app.js';

/**
 * Plan 18: Spark Coach only where OpenAI supports it. FICTIONAL members and `mock:` tokens; the client
 * address is supertest's loopback, mapped to a country by a fixed resolver (no database file needed).
 */

let replSet: MongoMemoryReplSet | undefined;
let database: Database;
let uri: string;

beforeAll(async () => {
  if (process.env.MONGODB_TEST_URI) {
    uri = process.env.MONGODB_TEST_URI.replace(/\/[^/?]*(\?|$)/, '/blinger_regions_test$1');
  } else {
    replSet = await MongoMemoryReplSet.create({ replSet: { count: 1, storageEngine: 'wiredTiger' } });
    uri = replSet.getUri('blinger_regions_test');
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

/** `country` is where the loopback address appears to be; null = not in the database (unknown). */
function makeApp(country: string | null, env: Record<string, string> = {}) {
  const clock = fixedClock('2026-01-15T12:00:00.000Z');
  const config = testConfig({
    MONGODB_URI: uri,
    AI_ENABLED: 'true',
    OPENAI_API_KEY: 'sk-FICTIONAL-not-used',
    OPENAI_MODEL: 'fictional-model',
    AI_MONTHLY_BUDGET: '10',
    AI_REGION_CHECK: 'enforce',
    AI_REGION_STORE_COUNTRY: 'required',
    ...env,
  });
  const { logger, lines } = captureLogger();
  const ai = createMockAiProvider();
  const table: Record<string, string> = country ? { '127.0.0.1': country, '::1': country } : {};
  const providers = { ...createProviders(config, clock), ai, geo: createFixedCountryResolver(table) };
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
  return { app, ai, services, logLines: lines };
}
type App = ReturnType<typeof makeApp>['app'];

const as = (subject: string) => ({ Authorization: `Bearer mock:${subject}` });
let keys = 0;
const coach = (app: App, store?: string) => {
  const req = request(app)
    .post('/api/v1/ai/profile-coach')
    .set(as('fictional-ada'))
    .set('Idempotency-Key', `region-test-key-${++keys}`);
  if (store) req.set('X-Store-Country', store);
  return req.send({ bio: 'I like hiking and books.', interests: ['hiking'] });
};
const usage = async (app: App, store?: string) => {
  const req = request(app).get('/api/v1/usage/me').set(as('fictional-ada'));
  if (store) req.set('X-Store-Country', store);
  return (await req.expect(200)).body.data as {
    quotas: { sparkCoach: { monthly: { used: number } } };
    capabilities: { sparkCoach: boolean; aiDatePlanner: boolean };
    availability: { sparkCoach: string };
  };
};
const spend = () => database.connection.db!.collection('ai_spend').countDocuments();

describe('Spark Coach regions', () => {
  it('answers a supported region and uses one allowance', async () => {
    const { app } = makeApp('GB');
    await coach(app, 'GBR').expect(200);
    const u = await usage(app, 'GBR');
    expect(u.quotas.sparkCoach.monthly.used).toBe(1);
    expect(u.availability.sparkCoach).toBe('available');
    expect(u.capabilities.sparkCoach).toBe(true);
  });

  it.each([
    ['China mainland IP', 'CN', 'GBR', 'unsupported'],
    ['Hong Kong IP', 'HK', 'GBR', 'unsupported'],
    ['China mainland store', 'GB', 'CHN', 'unsupported'],
    ['unknown IP', null, 'GBR', 'unknown'],
    ['no store country', 'GB', undefined, 'unknown'],
    ['unreadable store country', 'GB', 'Narnia', 'unknown'],
  ] as const)('refuses %s with no allowance or budget used', async (_name, country, store, reason) => {
    const { app, ai, logLines } = makeApp(country);
    const res = await coach(app, store).expect(403);
    expect(res.body.error).toMatchObject({ code: 'AI_REGION_UNAVAILABLE', details: { reason } });
    expect(ai.calls).toBe(0);
    expect((await usage(app, store)).quotas.sparkCoach.monthly.used).toBe(0);
    expect(await spend()).toBe(0);
    // Logged with the reason only: no address or country.
    const line = logLines.find((l) => l.includes('ai.region_refused'))!;
    expect(line).toContain(reason);
    expect(line).not.toMatch(/127\.0\.0\.1|"CN"|"HK"|CHN|GBR/);
  });

  it('reports availability on /usage/me and /subscriptions/me so Plus is sold without AI', async () => {
    const { app } = makeApp('CN');
    const u = await usage(app, 'CHN');
    expect(u.capabilities).toMatchObject({ sparkCoach: false, aiDatePlanner: false });
    expect(u.availability.sparkCoach).toBe('region-unsupported');
    const sub = (
      await request(app)
        .get('/api/v1/subscriptions/me')
        .set(as('fictional-ada'))
        .set('X-Store-Country', 'CHN')
    ).body.data as { capabilities: { sparkCoach: boolean }; availability: { sparkCoach: string } };
    expect(sub.capabilities.sparkCoach).toBe(false);
    expect(sub.availability.sparkCoach).toBe('region-unsupported');
  });

  it('keeps dating features working from an unsupported region', async () => {
    const { app, services } = makeApp('CN');
    const id = (
      (await request(app).get('/api/v1/users/me').set(as('fictional-ada')).expect(200)).body.data as {
        id: string;
      }
    ).id;
    await services.models.User.updateOne({ _id: id }, { $set: { status: 'active' } });
    await services.models.Profile.create([
      {
        _id: id,
        displayName: 'FictionalAda',
        birthDate: new Date('1995-06-01T00:00:00Z'),
        areaLabel: 'Test Area',
        goals: ['long-term'],
        gender: 'woman',
        showMe: 'everyone',
        interests: ['Cooking'],
      },
    ]);
    await request(app).get('/api/v1/profiles/options').set(as('fictional-ada')).expect(200);
    await request(app)
      .get('/api/v1/discovery')
      .set(as('fictional-ada'))
      .set('X-Store-Country', 'CHN')
      .expect(200);
    await request(app).get('/api/v1/matches').set(as('fictional-ada')).expect(200);
  });

  it('answers on the IP country alone when no store country is sent and AI_REGION_STORE_COUNTRY=optional', async () => {
    const { app } = makeApp('GB', { AI_REGION_STORE_COUNTRY: 'optional' });
    await coach(app).expect(200);
    expect((await usage(app)).availability.sparkCoach).toBe('available');
    const china = makeApp('GB', { AI_REGION_STORE_COUNTRY: 'optional' }).app;
    const res = await coach(china, 'CHN').expect(403);
    expect(res.body.error).toMatchObject({ details: { reason: 'unsupported' } });
  });

  it('skips the check when AI_REGION_CHECK=off', async () => {
    const { app } = makeApp('CN', { AI_REGION_CHECK: 'off' });
    await coach(app).expect(200);
    expect((await usage(app)).availability.sparkCoach).toBe('available');
  });

  it('accepts the header from browsers (CORS)', async () => {
    const { app } = makeApp('GB', { CORS_ORIGINS: 'http://localhost:8081' });
    const res = await request(app)
      .options('/api/v1/usage/me')
      .set('Origin', 'http://localhost:8081')
      .set('Access-Control-Request-Method', 'GET')
      .set('Access-Control-Request-Headers', 'x-store-country');
    expect(String(res.headers['access-control-allow-headers'])).toContain('X-Store-Country');
  });
});
