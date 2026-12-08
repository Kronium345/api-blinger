import { createHash, createHmac } from 'node:crypto';
import { MongoMemoryReplSet } from 'mongodb-memory-server';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createApp } from '../../src/app.js';
import { createProviders, createServices } from '../../src/container.js';
import { createDatabase, type Database } from '../../src/database/mongo.js';
import { createModels, syncIndexes } from '../../src/database/models.js';
import { fixedClock } from '../../src/lib/clock.js';
import { createMemoryMailer, type Mailer } from '../../src/lib/mailer/mailer.js';
import { AGREEMENT_VERSION } from '../../src/modules/profiles/profile-options.js';
import type { WelcomePublisher } from '../../src/modules/welcome/welcome.service.js';
import { captureLogger, testConfig } from '../helpers/test-app.js';

/** Plan 19: the welcome email through the outbox and QStash. FICTIONAL members on example.test only. */

let replSet: MongoMemoryReplSet | undefined;
let database: Database;
let uri: string;

beforeAll(async () => {
  if (process.env.MONGODB_TEST_URI) {
    uri = process.env.MONGODB_TEST_URI.replace(/\/[^/?]*(\?|$)/, '/blinger_welcome_test$1');
  } else {
    replSet = await MongoMemoryReplSet.create({ replSet: { count: 1, storageEngine: 'wiredTiger' } });
    uri = replSet.getUri('blinger_welcome_test');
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

const CURRENT_KEY = 'sig_test_current_fictional_key_000000';
const NEXT_KEY = 'sig_test_next_fictional_key_11111111';
const PUBLIC = 'https://api.example.test';
const ROUTE = `${PUBLIC}/api/v1/jobs/welcome-email`;

function makeApp(options: { env?: Record<string, string>; qstash?: boolean; mailer?: Mailer | null } = {}) {
  const clock = fixedClock('2026-01-15T12:00:00.000Z');
  const qstashEnv: Record<string, string> = options.qstash
    ? {
        PUBLIC_API_URL: PUBLIC,
        QSTASH_TOKEN: 'fictional-token',
        QSTASH_CURRENT_SIGNING_KEY: CURRENT_KEY,
        QSTASH_NEXT_SIGNING_KEY: NEXT_KEY,
      }
    : {};
  const config = testConfig({ MONGODB_URI: uri, ...qstashEnv, ...options.env });
  const { logger, lines } = captureLogger();
  const memory = createMemoryMailer();
  const published: { url: string; body: { userId: string }; deduplicationId: string }[] = [];
  const publisher: WelcomePublisher = {
    publish(input) {
      published.push(input);
      return Promise.resolve();
    },
  };
  const providers = createProviders(config, clock);
  const services = createServices({
    config,
    connection: database.connection,
    providers,
    clock,
    logger,
    mailer: options.mailer !== undefined ? options.mailer : memory.mailer,
    welcomePublisher: options.qstash ? publisher : null,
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
  return { app, services, sent: memory.sent, published, lines };
}

type App = ReturnType<typeof makeApp>['app'];
const as = (subject: string) => ({ Authorization: `Bearer mock:${subject}` });
const valid = {
  displayName: 'Ada',
  birthDate: '1996-04-20',
  areaId: 'leeds',
  goals: ['long-term'],
  gender: 'woman',
  showMe: 'everyone',
  interests: ['Cooking', 'hiking', 'Live music'],
  acceptAgreementVersion: AGREEMENT_VERSION,
};

/** Creates the account with an address (as Apple, Google or email sign-in would store it). */
async function member(app: App, subject: string, email: string | null = `${subject}@example.test`) {
  const id = (await request(app).get('/api/v1/users/me').set(as(subject)).expect(200)).body.data.id as string;
  if (email)
    await createModels(database.connection).User.updateOne({ _id: id }, { $set: { verifiedEmail: email } });
  return id;
}
const save = (app: App, subject: string, body: Record<string, unknown> = valid) =>
  request(app).put('/api/v1/profiles/me').set(as(subject)).send(body);

const b64url = (data: string | Buffer) => Buffer.from(data).toString('base64url');
/** A QStash-style signature: an HS256 JWT over the exact URL and the body's SHA-256. */
function sign(body: string, options: { key?: string; url?: string } = {}) {
  const now = Math.floor(Date.now() / 1000);
  const header = b64url(JSON.stringify({ alg: 'HS256', typ: 'JWT' }));
  const claims = b64url(
    JSON.stringify({
      iss: 'Upstash',
      sub: options.url ?? ROUTE,
      exp: now + 300,
      nbf: now - 5,
      iat: now,
      jti: `jwt_${now}`,
      body: createHash('sha256').update(body).digest('base64url'),
    }),
  );
  const signature = createHmac('sha256', options.key ?? CURRENT_KEY)
    .update(`${header}.${claims}`)
    .digest('base64url');
  return `${header}.${claims}.${signature}`;
}
const call = (app: App, body: string, signature?: string) => {
  const req = request(app).post('/api/v1/jobs/welcome-email').set('Content-Type', 'application/json');
  return (signature ? req.set('Upstash-Signature', signature) : req).send(body);
};

describe('welcome email without QStash (sent directly)', () => {
  it('queues one job on the first save, sends once with the first name, and never again', async () => {
    const { app, services, sent, lines } = makeApp();
    const id = await member(app, 'fictional-ada');
    await save(app, 'fictional-ada').expect(200);
    await save(app, 'fictional-ada', { ...valid, bio: 'An edit, still fictional.' }).expect(200);
    const models = createModels(database.connection);
    expect(await models.Outbox.countDocuments({ type: 'welcome-email' })).toBe(1);
    await services.worker.drain();
    expect(sent).toHaveLength(1);
    expect(sent[0]!.to).toBe('fictional-ada@example.test');
    expect(sent[0]!.subject).toBe('Welcome to Blinger');
    expect(sent[0]!.html).toContain('Hi Ada,');
    expect(sent[0]!.text).toContain('Hi Ada,');
    // The address is never logged.
    expect(lines.join('\n')).not.toContain('fictional-ada@example.test');
    // A second save, a re-run of the job and a direct call all leave it at one.
    await save(app, 'fictional-ada', { ...valid, bio: 'Another fictional edit.' }).expect(200);
    await services.worker.drain();
    expect(await services.welcome.deliver(id)).toBe('skipped');
    expect(sent).toHaveLength(1);
  });

  it('sends nothing to an under-18', async () => {
    const { app, services, sent } = makeApp();
    await member(app, 'fictional-kid');
    await save(app, 'fictional-kid', { ...valid, birthDate: '2008-01-16' }).expect(403);
    await services.worker.drain();
    expect(sent).toHaveLength(0);
    expect(await createModels(database.connection).Outbox.countDocuments({ type: 'welcome-email' })).toBe(0);
  });

  it('skips an account deleted before the job runs, one without an address, and mail that is off', async () => {
    const gone = makeApp();
    const id = await member(gone.app, 'fictional-gone');
    await save(gone.app, 'fictional-gone').expect(200);
    await gone.services.users.requestDeletion(id);
    await gone.services.worker.drain();
    expect(gone.sent).toHaveLength(0);

    const noAddress = makeApp();
    await member(noAddress.app, 'fictional-noaddress', null);
    await save(noAddress.app, 'fictional-noaddress').expect(200);
    await noAddress.services.worker.drain();
    expect(noAddress.sent).toHaveLength(0);

    const off = makeApp({ mailer: null });
    await member(off.app, 'fictional-off');
    await save(off.app, 'fictional-off').expect(200);
    await off.services.worker.drain();
    const job = await createModels(database.connection)
      .Outbox.findOne({ key: /^welcome:/, status: 'done' })
      .lean();
    expect(job).not.toBeNull();
  });

  it('works with an Apple private-relay address and can be switched off', async () => {
    const relay = makeApp();
    await member(relay.app, 'fictional-relay', 'x7k2fictional@privaterelay.appleid.com');
    await save(relay.app, 'fictional-relay').expect(200);
    await relay.services.worker.drain();
    expect(relay.sent.map((m) => m.to)).toEqual(['x7k2fictional@privaterelay.appleid.com']);

    const disabled = makeApp({ env: { WELCOME_EMAIL_ENABLED: 'false' } });
    await member(disabled.app, 'fictional-quiet');
    await save(disabled.app, 'fictional-quiet').expect(200);
    await disabled.services.worker.drain();
    expect(disabled.sent).toHaveLength(0);
  });

  it('releases the claim when sending fails, so a retry can send', async () => {
    let fail = true;
    const delivered: string[] = [];
    const flaky: Mailer = {
      send(message) {
        if (fail) return Promise.reject(new Error('smtp down'));
        delivered.push(message.to);
        return Promise.resolve();
      },
    };
    const { app, services } = makeApp({ mailer: flaky });
    const id = await member(app, 'fictional-retry');
    await save(app, 'fictional-retry').expect(200);
    await expect(services.welcome.deliver(id)).rejects.toThrow('smtp down');
    fail = false;
    expect(await services.welcome.deliver(id)).toBe('sent');
    expect(delivered).toEqual(['fictional-retry@example.test']);
  });

  it('answers 404 on the QStash route when signing keys are not set', async () => {
    const { app } = makeApp();
    await call(app, '{"userId":"x"}', sign('{"userId":"x"}')).expect(404);
  });
});

describe('welcome email through QStash', () => {
  it('publishes only the user id, then sends when QStash calls back with a valid signature', async () => {
    const { app, services, sent, published } = makeApp({ qstash: true });
    const id = await member(app, 'fictional-bea');
    await save(app, 'fictional-bea', { ...valid, displayName: 'Bea' }).expect(200);
    await services.worker.drain();
    expect(sent).toHaveLength(0);
    expect(published).toEqual([{ url: ROUTE, body: { userId: id }, deduplicationId: `welcome-${id}` }]);

    const body = JSON.stringify({ userId: id });
    const res = await call(app, body, sign(body)).expect(200);
    expect(res.body.data.outcome).toBe('sent');
    expect(sent).toHaveLength(1);
    expect(sent[0]!.html).toContain('Hi Bea,');
    // A redelivery never sends twice.
    expect((await call(app, body, sign(body)).expect(200)).body.data.outcome).toBe('skipped');
    // The next signing key works too (key rotation).
    expect((await call(app, body, sign(body, { key: NEXT_KEY })).expect(200)).body.data.outcome).toBe(
      'skipped',
    );
    expect(sent).toHaveLength(1);
  });

  it('refuses a missing, forged, wrong-URL or tampered signature', async () => {
    const { app, sent } = makeApp({ qstash: true });
    const id = await member(app, 'fictional-cy');
    await save(app, 'fictional-cy').expect(200);
    const body = JSON.stringify({ userId: id });
    await call(app, body).expect(401);
    await call(app, body, sign(body, { key: 'not-the-key-fictional-000000000' })).expect(401);
    await call(app, body, sign(body, { url: `${PUBLIC}/api/v1/other` })).expect(401);
    await call(app, JSON.stringify({ userId: 'someone-else' }), sign(body)).expect(401);
    await call(app, 'not json', sign('not json')).expect(400);
    expect(sent).toHaveLength(0);
  });

  it('falls back to sending directly when the API URL is not public https', async () => {
    const { app, services, sent, published } = makeApp({
      qstash: true,
      env: { PUBLIC_API_URL: 'http://192.168.1.20:5000' },
    });
    await member(app, 'fictional-dev');
    await save(app, 'fictional-dev').expect(200);
    await services.worker.drain();
    expect(published).toHaveLength(0);
    expect(sent).toHaveLength(1);
  });
});
