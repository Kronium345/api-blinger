import { MongoMemoryReplSet } from 'mongodb-memory-server';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createApp } from '../../src/app.js';
import { createProviders, createServices } from '../../src/container.js';
import { createDatabase, type Database } from '../../src/database/mongo.js';
import { createModels, syncIndexes } from '../../src/database/models.js';
import { fixedClock } from '../../src/lib/clock.js';
import { createMemoryMailer } from '../../src/lib/mailer/mailer.js';
import { captureLogger, testConfig } from '../helpers/test-app.js';

/** Email code sign-in against a real MongoDB. FICTIONAL addresses on example.com only. */

let replSet: MongoMemoryReplSet | undefined;
let database: Database;
let uri: string;

beforeAll(async () => {
  if (process.env.MONGODB_TEST_URI) {
    uri = process.env.MONGODB_TEST_URI.replace(/\/[^/?]*(\?|$)/, '/blinger_email_test$1');
  } else {
    replSet = await MongoMemoryReplSet.create({ replSet: { count: 1, storageEngine: 'wiredTiger' } });
    uri = replSet.getUri('blinger_email_test');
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

function makeApp(env: Record<string, string> = {}) {
  const clock = fixedClock('2026-01-15T12:00:00.000Z');
  const config = testConfig({ MONGODB_URI: uri, ...env });
  const { logger, lines } = captureLogger();
  const { mailer, sent } = createMemoryMailer();
  const providers = createProviders(config, clock);
  const services = createServices({
    config,
    connection: database.connection,
    providers,
    clock,
    logger,
    mailer,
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
  const lastCode = () => /(\d{6})/.exec(sent.at(-1)?.text ?? '')?.[1] ?? '';
  return { app, clock, services, sent, lines, lastCode };
}

const start = (app: ReturnType<typeof makeApp>['app'], email: string) =>
  request(app).post('/api/v1/auth/email/start').send({ email });
const verify = (app: ReturnType<typeof makeApp>['app'], email: string, code: string) =>
  request(app).post('/api/v1/auth/email/verify').send({ email, code });

describe('email sign-in', () => {
  it('sends a code, signs in, and signs in again to the same account; the email never reaches the logs', async () => {
    const ctx = makeApp();
    const res = await start(ctx.app, 'Ada@Example.com').expect(202);
    expect(res.body).toEqual({ data: { sent: true } });
    expect(ctx.sent).toHaveLength(1);
    expect(ctx.sent[0]!.to).toBe('ada@example.com');
    const first = await verify(ctx.app, 'ada@example.com', ctx.lastCode()).expect(200);
    expect(first.body.data.accessToken).toBeTruthy();

    // Single use.
    const used = ctx.lastCode();
    expect((await verify(ctx.app, 'ada@example.com', used).expect(400)).body.error.code).toBe('INVALID_CODE');

    await start(ctx.app, 'ada@example.com').expect(202);
    const second = await verify(ctx.app, ' ADA@example.com', ctx.lastCode()).expect(200);
    expect(second.body.data.userId).toBe(first.body.data.userId);
    expect(await ctx.services.models.User.countDocuments()).toBe(1);
    expect(await ctx.services.models.EmailCode.countDocuments()).toBe(0);
    expect(ctx.lines.join('\n')).not.toContain('ada@example.com');
  });

  it('answers the same for unknown addresses and ends a code after 5 wrong tries', async () => {
    const ctx = makeApp();
    const res = await start(ctx.app, 'nobody@example.com').expect(202);
    expect(res.body).toEqual({ data: { sent: true } });
    const right = ctx.lastCode();
    const wrong = right === '000000' ? '111111' : '000000';
    for (let i = 0; i < 4; i++) {
      expect((await verify(ctx.app, 'nobody@example.com', wrong).expect(400)).body.error.code).toBe(
        'INVALID_CODE',
      );
    }
    expect((await verify(ctx.app, 'nobody@example.com', wrong).expect(429)).body.error.code).toBe(
      'CODE_ATTEMPTS',
    );
    // The right code no longer works either.
    await verify(ctx.app, 'nobody@example.com', right).expect(400);
  });

  it('expires codes after 10 minutes and a new code replaces the old one', async () => {
    const ctx = makeApp();
    await start(ctx.app, 'bo@example.com').expect(202);
    const old = ctx.lastCode();
    await start(ctx.app, 'bo@example.com').expect(202);
    const fresh = ctx.lastCode();
    if (old !== fresh) await verify(ctx.app, 'bo@example.com', old).expect(400);
    ctx.clock.set('2026-01-15T12:10:01.000Z');
    await verify(ctx.app, 'bo@example.com', fresh).expect(400);
  });

  it('sends at most 3 codes per address in 15 minutes, still answering 202', async () => {
    const ctx = makeApp();
    for (let i = 0; i < 5; i++) await start(ctx.app, 'cy@example.com').expect(202);
    expect(ctx.sent).toHaveLength(3);
    ctx.clock.set('2026-01-15T12:16:00.000Z');
    await start(ctx.app, 'cy@example.com').expect(202);
    expect(ctx.sent).toHaveLength(4);
  });

  it('accepts the fixed review code for the review address only, without sending email', async () => {
    const ctx = makeApp({ REVIEW_EMAIL: 'review@example.com', REVIEW_CODE: '246810' });
    await start(ctx.app, 'review@example.com').expect(202);
    expect(ctx.sent).toHaveLength(0);
    await verify(ctx.app, 'Review@example.com', '246810').expect(200);
    await verify(ctx.app, 'someone@example.com', '246810').expect(400);
  });

  it('an email member can delete their account after a fresh code', async () => {
    const ctx = makeApp();
    await start(ctx.app, 'dee@example.com').expect(202);
    const session = (await verify(ctx.app, 'dee@example.com', ctx.lastCode()).expect(200)).body.data as {
      accessToken: string;
    };
    ctx.clock.set('2026-01-15T12:11:00.000Z');
    await request(ctx.app)
      .delete('/api/v1/users/me')
      .set('Authorization', `Bearer ${session.accessToken}`)
      .expect(401);
    await start(ctx.app, 'dee@example.com').expect(202);
    const fresh = (await verify(ctx.app, 'dee@example.com', ctx.lastCode()).expect(200)).body.data as {
      accessToken: string;
    };
    await request(ctx.app)
      .delete('/api/v1/users/me')
      .set('Authorization', `Bearer ${fresh.accessToken}`)
      .expect(202);
  });

  it('is off without a mailer (production without Gmail settings)', async () => {
    const config = testConfig({ MONGODB_URI: uri });
    const clock = fixedClock('2026-01-15T12:00:00.000Z');
    const { logger } = captureLogger();
    const providers = createProviders(config, clock);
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
    expect((await start(app, 'eve@example.com').expect(503)).body.error.code).toBe('FEATURE_DISABLED');
  });
});
