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

type App = ReturnType<typeof makeApp>['app'];
const PASSWORD = 'correct horse battery';
const signUp = (app: App, email: string, password = PASSWORD) =>
  request(app).post('/api/v1/auth/email/signup').send({ email, password });
const confirm = (app: App, email: string, code: string) =>
  request(app).post('/api/v1/auth/email/signup/confirm').send({ email, code });
const signIn = (app: App, email: string, password = PASSWORD) =>
  request(app).post('/api/v1/auth/email/signin').send({ email, password });
const forgot = (app: App, email: string) => request(app).post('/api/v1/auth/email/forgot').send({ email });
const reset = (app: App, email: string, code: string, password: string) =>
  request(app).post('/api/v1/auth/email/reset').send({ email, code, password });

async function createAccount(ctx: ReturnType<typeof makeApp>, email: string) {
  await signUp(ctx.app, email).expect(202);
  return (await confirm(ctx.app, email, ctx.lastCode()).expect(200)).body.data as {
    accessToken: string;
    refreshToken: string;
    userId: string;
  };
}

describe('email and password accounts', () => {
  it('signs up with a confirmed code, then signs in; nothing sensitive reaches the logs', async () => {
    const ctx = makeApp();
    const res = await signUp(ctx.app, 'Ada@Example.com').expect(202);
    expect(res.body).toEqual({ data: { sent: true } });
    expect(ctx.sent).toHaveLength(1);
    expect(ctx.sent[0]!.to).toBe('ada@example.com');
    // Nothing is created until the code is confirmed.
    expect(await ctx.services.models.User.countDocuments()).toBe(0);
    const created = await confirm(ctx.app, 'ada@example.com', ctx.lastCode()).expect(200);
    expect(created.body.data.accessToken).toBeTruthy();
    const again = await signIn(ctx.app, ' ADA@example.com').expect(200);
    expect(again.body.data.userId).toBe(created.body.data.userId);
    const stored = await ctx.services.models.User.findOne()
      .select('+passwordHash')
      .lean<{ passwordHash: string }>();
    expect(stored?.passwordHash).toMatch(/^\$2[aby]\$/);
    const logs = ctx.lines.join('\n');
    expect(logs).not.toContain('ada@example.com');
    expect(logs).not.toContain(PASSWORD);
    expect(logs).not.toContain(stored!.passwordHash);
  });

  it('refuses short passwords and does not trim them', async () => {
    const ctx = makeApp();
    await signUp(ctx.app, 'bo@example.com', 'too-short').expect(400);
    await createAccount(ctx, 'bo@example.com');
    await signIn(ctx.app, 'bo@example.com', ` ${PASSWORD} `).expect(401);
  });

  it('signing up with a registered address sends a notice, not a code, and creates nothing', async () => {
    const ctx = makeApp();
    await createAccount(ctx, 'cy@example.com');
    const res = await signUp(ctx.app, 'cy@example.com', 'a different password').expect(202);
    expect(res.body).toEqual({ data: { sent: true } });
    expect(ctx.sent.at(-1)!.subject).toMatch(/already have/);
    expect(ctx.lastCode()).toBe('');
    expect(await ctx.services.models.User.countDocuments()).toBe(1);
    await signIn(ctx.app, 'cy@example.com', 'a different password').expect(401);
  });

  it('gives the same answer for a wrong password and an unknown address, and pauses after 10 failures', async () => {
    const ctx = makeApp();
    await createAccount(ctx, 'dee@example.com');
    const wrong = await signIn(ctx.app, 'dee@example.com', 'not the password').expect(401);
    const unknown = await signIn(ctx.app, 'nobody@example.com', 'not the password').expect(401);
    expect(wrong.body.error.code).toBe('INVALID_CREDENTIALS');
    expect(unknown.body.error.code).toBe('INVALID_CREDENTIALS');
    expect(wrong.body.error.message).toBe(unknown.body.error.message);
    for (let i = 0; i < 9; i++) await signIn(ctx.app, 'dee@example.com', 'not the password').expect(401);
    expect((await signIn(ctx.app, 'dee@example.com').expect(429)).body.error.code).toBe('TOO_MANY_ATTEMPTS');
    ctx.clock.set('2026-01-15T12:16:00.000Z');
    await signIn(ctx.app, 'dee@example.com').expect(200);
  });

  it('confirm codes are single use, end after 5 wrong tries and expire after 10 minutes', async () => {
    const ctx = makeApp();
    await signUp(ctx.app, 'eve@example.com').expect(202);
    const right = ctx.lastCode();
    const wrong = right === '000000' ? '111111' : '000000';
    for (let i = 0; i < 4; i++) await confirm(ctx.app, 'eve@example.com', wrong).expect(400);
    expect((await confirm(ctx.app, 'eve@example.com', wrong).expect(429)).body.error.code).toBe(
      'CODE_ATTEMPTS',
    );
    await confirm(ctx.app, 'eve@example.com', right).expect(400);
    await signUp(ctx.app, 'eve@example.com').expect(202);
    const fresh = ctx.lastCode();
    ctx.clock.set('2026-01-15T12:10:01.000Z');
    await confirm(ctx.app, 'eve@example.com', fresh).expect(400);
  });

  it('resets a forgotten password, ends old sessions, and answers the same for unknown addresses', async () => {
    const ctx = makeApp();
    const first = await createAccount(ctx, 'fay@example.com');
    const before = ctx.sent.length;
    await forgot(ctx.app, 'nobody@example.com').expect(202);
    expect(ctx.sent).toHaveLength(before);
    await forgot(ctx.app, 'fay@example.com').expect(202);
    expect(ctx.sent.at(-1)!.subject).toMatch(/Reset/);
    // A sign-up code can't be used to reset, and the reset code can't confirm a sign-up.
    await confirm(ctx.app, 'fay@example.com', ctx.lastCode()).expect(400);
    await forgot(ctx.app, 'fay@example.com').expect(202);
    const after = await reset(ctx.app, 'fay@example.com', ctx.lastCode(), 'a brand new passphrase').expect(
      200,
    );
    expect(after.body.data.userId).toBe(first.userId);
    await request(ctx.app)
      .post('/api/v1/auth/refresh')
      .send({ refreshToken: first.refreshToken })
      .expect(401);
    await signIn(ctx.app, 'fay@example.com').expect(401);
    await signIn(ctx.app, 'fay@example.com', 'a brand new passphrase').expect(200);
  });

  it('a code-only account from before passwords sets one with Forgot password', async () => {
    const ctx = makeApp();
    // Plan 10 accounts were created by a code and have no password.
    const { userId } = await createAccount(ctx, 'gus@example.com');
    await ctx.services.models.User.updateOne({ _id: userId }, { $unset: { passwordHash: 1 } });
    await signIn(ctx.app, 'gus@example.com').expect(401);
    await forgot(ctx.app, 'gus@example.com').expect(202);
    await reset(ctx.app, 'gus@example.com', ctx.lastCode(), PASSWORD).expect(200);
    await signIn(ctx.app, 'gus@example.com').expect(200);
  });

  it('the review address signs in with the review password, without sign-up or email', async () => {
    const ctx = makeApp({ REVIEW_EMAIL: 'review@example.com', REVIEW_PASSWORD: 'review-password-1' });
    await signIn(ctx.app, 'Review@example.com', 'review-password-1').expect(200);
    await signIn(ctx.app, 'review@example.com', 'wrong-password-1').expect(401);
    await signUp(ctx.app, 'review@example.com').expect(202);
    expect(ctx.sent).toHaveLength(0);
  });

  it('an email member can delete their account after signing in again', async () => {
    const ctx = makeApp();
    const session = await createAccount(ctx, 'hal@example.com');
    ctx.clock.set('2026-01-15T12:11:00.000Z');
    await request(ctx.app)
      .delete('/api/v1/users/me')
      .set('Authorization', `Bearer ${session.accessToken}`)
      .expect(401);
    const fresh = (await signIn(ctx.app, 'hal@example.com').expect(200)).body.data as { accessToken: string };
    await request(ctx.app)
      .delete('/api/v1/users/me')
      .set('Authorization', `Bearer ${fresh.accessToken}`)
      .expect(202);
  });

  it('a banned email member gets ACCOUNT_DISABLED at sign-in and sign-up, not "wrong password" (plan 14)', async () => {
    const ctx = makeApp();
    const session = await createAccount(ctx, 'ivy@example.com');
    const userId = (
      await request(ctx.app)
        .get('/api/v1/users/me')
        .set('Authorization', `Bearer ${session.accessToken}`)
        .expect(200)
    ).body.data.id as string;
    const { finalized } = await ctx.services.moderation.ban(userId, {
      now: true,
      category: 'scam',
      moderator: 'test',
    });
    expect(finalized).toBe(true);
    expect((await signIn(ctx.app, 'ivy@example.com').expect(403)).body.error.code).toBe('ACCOUNT_DISABLED');
    expect((await signIn(ctx.app, 'Ivy@Example.com', 'another password!').expect(403)).body.error.code).toBe(
      'ACCOUNT_DISABLED',
    );
    await signUp(ctx.app, 'ivy@example.com').expect(202);
    expect((await confirm(ctx.app, 'ivy@example.com', ctx.lastCode()).expect(403)).body.error.code).toBe(
      'ACCOUNT_DISABLED',
    );
    // Someone else is unaffected.
    expect((await signIn(ctx.app, 'jo@example.com').expect(401)).body.error.code).toBe('INVALID_CREDENTIALS');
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
    expect((await signUp(app, 'ivy@example.com').expect(503)).body.error.code).toBe('FEATURE_DISABLED');
  });
});
