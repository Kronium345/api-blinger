import { MongoMemoryReplSet } from 'mongodb-memory-server';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createApp } from '../../src/app.js';
import { createProviders, createServices } from '../../src/container.js';
import { createDatabase, type Database } from '../../src/database/mongo.js';
import { createModels, syncIndexes } from '../../src/database/models.js';
import { createMockAgeCheckProvider } from '../../src/integrations/didit/age-check.mock.js';
import { fixedClock } from '../../src/lib/clock.js';
import { AGREEMENT_VERSION } from '../../src/modules/profiles/profile-options.js';
import { captureLogger, testConfig } from '../helpers/test-app.js';

/**
 * Plan 22: risk-based age assurance with photo-ID checks. FICTIONAL members, `mock:` tokens and the mock
 * provider (outcomes scripted with `decide`, webhooks signed with `x-mock-signature: ok`). Today is
 * 2026-01-15, so 2004-06-01 is 21 and 1990-03-03 is 35.
 */

let replSet: MongoMemoryReplSet | undefined;
let database: Database;
let uri: string;

beforeAll(async () => {
  if (process.env.MONGODB_TEST_URI) {
    uri = process.env.MONGODB_TEST_URI.replace(/\/[^/?]*(\?|$)/, '/blinger_age_test$1');
  } else {
    replSet = await MongoMemoryReplSet.create({ replSet: { count: 1, storageEngine: 'wiredTiger' } });
    uri = replSet.getUri('blinger_age_test');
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
  const config = testConfig({
    MONGODB_URI: uri,
    AGE_ASSURANCE_MODE: 'risk',
    AGE_CHECK_MONTHLY_BUDGET: '100',
    ...env,
  });
  const { logger, lines } = captureLogger();
  const ageCheck = createMockAgeCheckProvider();
  const providers = { ...createProviders(config, clock), ageCheck };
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
  return { app, ageCheck, services, logLines: lines };
}
type App = ReturnType<typeof makeApp>['app'];

const as = (subject: string) => ({ Authorization: `Bearer mock:${subject}` });

const profile = (birthDate: string, name = 'Ada') => ({
  displayName: name,
  birthDate,
  areaId: 'leeds',
  goals: ['long-term'],
  gender: 'woman',
  showMe: 'everyone',
  interests: ['Cooking', 'hiking', 'Live music'],
  customInterests: [],
  bio: '',
  acceptAgreementVersion: AGREEMENT_VERSION,
});

async function onboard(app: App, subject: string, birthDate: string, name?: string) {
  await request(app).put('/api/v1/profiles/me').set(as(subject)).send(profile(birthDate, name)).expect(200);
  return (await request(app).get('/api/v1/users/me').set(as(subject)).expect(200)).body.data.id as string;
}
const status = async (app: App, subject: string) =>
  (await request(app).get('/api/v1/age-assurance/me').set(as(subject)).expect(200)).body.data
    .status as string;
const start = (app: App, subject: string) =>
  request(app).post('/api/v1/age-assurance/session').set(as(subject));
const webhook = (app: App, sessionId: string, signed = true) =>
  request(app)
    .post('/api/v1/age-assurance/webhook')
    .set('Content-Type', 'application/json')
    .set(signed ? { 'x-mock-signature': 'ok' } : {})
    .send(JSON.stringify({ session_id: sessionId, status: 'Approved' }));
const sessionOf = async (services: ReturnType<typeof makeApp>['services'], userId: string) =>
  (
    await services.models.User.findById(userId, 'ageAssurance').lean<{
      ageAssurance?: { sessionId?: string };
    }>()
  )?.ageAssurance?.sessionId ?? '';

describe('who must check', () => {
  it('a declared 35-year-old with no signals goes straight to Discover', async () => {
    const { app } = makeApp();
    await onboard(app, 'fictional-ada', '1990-03-03');
    expect(await status(app, 'fictional-ada')).toBe('not_required');
    await request(app).get('/api/v1/discovery').set(as('fictional-ada')).expect(200);
  });

  it('a declared 21-year-old must check: restricted and hidden, safety still open', async () => {
    const { app, services } = makeApp();
    await onboard(app, 'fictional-bo', '2004-06-01', 'Bo');
    const adaId = await onboard(app, 'fictional-ada', '1990-03-03');
    expect(await status(app, 'fictional-bo')).toBe('check_required');
    const res = await request(app).get('/api/v1/discovery').set(as('fictional-bo')).expect(403);
    expect(res.body.error).toMatchObject({
      code: 'AGE_ASSURANCE_REQUIRED',
      details: { status: 'check_required' },
    });
    await request(app)
      .post('/api/v1/likes')
      .set(as('fictional-bo'))
      .send({ targetId: adaId, action: 'like' })
      .expect(403);
    await request(app).get('/api/v1/matches').set(as('fictional-bo')).expect(403);
    // Never blocked: safety, own profile, account.
    await request(app).post('/api/v1/blocks').set(as('fictional-bo')).send({ targetId: adaId }).expect(201);
    await request(app).get('/api/v1/profiles/me').set(as('fictional-bo')).expect(200);
    await request(app).get('/api/v1/users/me').set(as('fictional-bo')).expect(200);
    // Hidden from others.
    const boId = (await request(app).get('/api/v1/users/me').set(as('fictional-bo'))).body.data.id as string;
    const hold = await services.models.Profile.findById(boId, 'ageHold').lean<{ ageHold?: boolean }>();
    expect(hold?.ageHold).toBe(true);
  });

  it('a store under-18 signal blocks; an adult signal changes nothing', async () => {
    const { app } = makeApp();
    await onboard(app, 'fictional-ada', '1990-03-03');
    await request(app)
      .post('/api/v1/age-assurance/signal')
      .set(as('fictional-ada'))
      .send({ storeAgeSignal: 'adult' })
      .expect(200);
    expect(await status(app, 'fictional-ada')).toBe('not_required');
    const res = await request(app)
      .post('/api/v1/age-assurance/signal')
      .set(as('fictional-ada'))
      .send({ storeAgeSignal: 'under18' })
      .expect(200);
    expect(res.body.data.status).toBe('blocked');
    await request(app)
      .post('/api/v1/age-assurance/signal')
      .set(as('fictional-ada'))
      .send({ storeAgeSignal: 'unknown' })
      .expect(200);
    expect(await status(app, 'fictional-ada')).toBe('blocked');
  });

  it('an underage report pauses a 35-year-old until they check', async () => {
    const { app } = makeApp();
    const adaId = await onboard(app, 'fictional-ada', '1990-03-03');
    await onboard(app, 'fictional-cy', '1991-01-01', 'Cy');
    await request(app)
      .post('/api/v1/reports')
      .set(as('fictional-cy'))
      .send({ targetId: adaId, reason: 'underage' })
      .expect(201);
    expect(await status(app, 'fictional-ada')).toBe('check_required');
    await request(app).get('/api/v1/discovery').set(as('fictional-ada')).expect(403);
  });

  it('everyone mode checks a 35-year-old too; off mode checks nobody', async () => {
    const everyone = makeApp({ AGE_ASSURANCE_MODE: 'everyone' });
    await onboard(everyone.app, 'fictional-ada', '1990-03-03');
    expect(await status(everyone.app, 'fictional-ada')).toBe('check_required');
    const off = makeApp({ AGE_ASSURANCE_MODE: 'off' });
    await onboard(off.app, 'fictional-dee', '2004-06-01', 'Dee');
    expect(await status(off.app, 'fictional-dee')).toBe('not_required');
    await request(off.app).get('/api/v1/discovery').set(as('fictional-dee')).expect(200);
  });

  it('existing members are assessed on their next request', async () => {
    const { app, services } = makeApp();
    const id = await onboard(app, 'fictional-bo', '2004-06-01', 'Bo');
    await services.models.User.updateOne({ _id: id }, { $unset: { ageAssurance: 1 } });
    await request(app).get('/api/v1/discovery').set(as('fictional-bo')).expect(403);
  });
});

describe('the photo-ID check', () => {
  it('passes with an adult ID showing the declared birthday, then deletes the provider copy', async () => {
    const { app, ageCheck, services } = makeApp();
    const id = await onboard(app, 'fictional-bo', '2004-06-01', 'Bo');
    const res = await start(app, 'fictional-bo').expect(200);
    expect(res.body.data.sessionToken).toMatch(/^mock-token-/);
    expect(await status(app, 'fictional-bo')).toBe('pending');
    const sessionId = await sessionOf(services, id);
    ageCheck.decide(sessionId, { status: 'Approved', documentBirthDate: '2004-06-01' });
    await webhook(app, sessionId).expect(200);
    expect(await status(app, 'fictional-bo')).toBe('passed');
    expect(ageCheck.sessions()).toEqual([]);
    await request(app).get('/api/v1/discovery').set(as('fictional-bo')).expect(200);
    const user = await services.models.User.findById(id).lean<Record<string, unknown>>();
    expect(JSON.stringify(user)).not.toContain('2004-06-01');
    expect((user as { ageAssurance: { sessionId?: string } }).ageAssurance.sessionId).toBeUndefined();
  });

  it('a different birthday on the ID waits for a person, who decides in the CLI', async () => {
    const { app, ageCheck, services } = makeApp();
    const id = await onboard(app, 'fictional-bo', '2004-06-01', 'Bo');
    await start(app, 'fictional-bo').expect(200);
    const sessionId = await sessionOf(services, id);
    ageCheck.decide(sessionId, { status: 'Approved', documentBirthDate: '2003-06-01' });
    await webhook(app, sessionId).expect(200);
    expect(await status(app, 'fictional-bo')).toBe('needs_review');
    expect(ageCheck.sessions()).toEqual([sessionId]); // kept for the moderator
    expect((await services.moderation.queue()).map((q) => q.group)).toContain('age');
    await start(app, 'fictional-bo').expect(409);
    expect(await services.ageAssurance.decide(id, 'pass', 'mod-a')).toBe('passed');
    expect(ageCheck.sessions()).toEqual([]);
    expect(await status(app, 'fictional-bo')).toBe('passed');
  });

  it('an under-18 ID is permanent', async () => {
    const { app, ageCheck, services } = makeApp();
    const id = await onboard(app, 'fictional-bo', '2004-06-01', 'Bo');
    await start(app, 'fictional-bo').expect(200);
    const sessionId = await sessionOf(services, id);
    ageCheck.decide(sessionId, { status: 'Approved', documentBirthDate: '2009-06-01' });
    await webhook(app, sessionId).expect(200);
    expect(await status(app, 'fictional-bo')).toBe('underage');
    const res = await request(app).get('/api/v1/discovery').set(as('fictional-bo')).expect(403);
    expect(res.body.error.code).toBe('UNDERAGE');
    await start(app, 'fictional-bo').expect(403);
  });

  it('a declined check can be tried again; the polling path applies results without a webhook', async () => {
    const { app, ageCheck, services } = makeApp();
    const id = await onboard(app, 'fictional-bo', '2004-06-01', 'Bo');
    await start(app, 'fictional-bo').expect(200);
    const sessionId = await sessionOf(services, id);
    ageCheck.decide(sessionId, { status: 'Declined', documentBirthDate: null });
    expect(await status(app, 'fictional-bo')).toBe('check_required');
    await start(app, 'fictional-bo').expect(200);
  });

  it('resuming an unfinished check reuses the session and costs nothing', async () => {
    const { app, ageCheck } = makeApp();
    await onboard(app, 'fictional-bo', '2004-06-01', 'Bo');
    await start(app, 'fictional-bo').expect(200);
    await start(app, 'fictional-bo').expect(200);
    expect(ageCheck.created).toBe(1);
  });

  it('refuses forged webhooks and changes nothing', async () => {
    const { app, ageCheck, services } = makeApp();
    const id = await onboard(app, 'fictional-bo', '2004-06-01', 'Bo');
    await start(app, 'fictional-bo').expect(200);
    const sessionId = await sessionOf(services, id);
    ageCheck.decide(sessionId, { status: 'In Progress', documentBirthDate: null });
    await webhook(app, sessionId, false).expect(401);
    expect(await status(app, 'fictional-bo')).toBe('pending');
  });

  it('limits checks a day and stops at the monthly budget without letting anyone through', async () => {
    const { app, ageCheck, services } = makeApp();
    const id = await onboard(app, 'fictional-bo', '2004-06-01', 'Bo');
    for (let i = 0; i < 3; i += 1) {
      await start(app, 'fictional-bo').expect(200);
      ageCheck.decide(await sessionOf(services, id), { status: 'Abandoned', documentBirthDate: null });
      expect(await status(app, 'fictional-bo')).toBe('check_required');
    }
    await start(app, 'fictional-bo').expect(429);

    await services.models.AgeCheckSpend.deleteMany({});
    const tight = makeApp({ AGE_CHECK_MONTHLY_BUDGET: '0.5' });
    await onboard(tight.app, 'fictional-cy', '2004-06-01', 'Cy');
    await onboard(tight.app, 'fictional-dee', '2004-06-01', 'Dee');
    await start(tight.app, 'fictional-cy').expect(200);
    const res = await start(tight.app, 'fictional-dee').expect(503);
    expect(res.body.error.message).toMatch(/try again tomorrow/);
    expect(await status(tight.app, 'fictional-dee')).toBe('check_required');
  });

  it('a moderator can send a member who passed back to a check', async () => {
    const { app, services } = makeApp();
    const id = await onboard(app, 'fictional-ada', '1990-03-03');
    await services.models.User.updateOne({ _id: id }, { $set: { 'ageAssurance.status': 'passed' } });
    expect(await services.ageAssurance.recheck(id, 'mod-a')).toBe('check_required');
    await request(app).get('/api/v1/discovery').set(as('fictional-ada')).expect(403);
  });
});

describe('deletion and export', () => {
  it('deleting the account deletes the provider session and the record', async () => {
    const { app, ageCheck, services } = makeApp();
    const id = await onboard(app, 'fictional-bo', '2004-06-01', 'Bo');
    await start(app, 'fictional-bo').expect(200);
    expect(ageCheck.sessions()).toHaveLength(1);
    await services.models.User.updateOne({ _id: id }, { $set: { status: 'deleting' } });
    await services.ageAssurance.forget(id);
    await services.users.processDeletion(id);
    expect(ageCheck.sessions()).toEqual([]);
    const user = await services.models.User.findById(id).lean<{ ageAssurance?: unknown }>();
    expect(user?.ageAssurance).toBeUndefined();
  });

  it('the export shows only the outcome', async () => {
    const { app, services } = makeApp();
    const id = await onboard(app, 'fictional-bo', '2004-06-01', 'Bo');
    const data = await services.dataExport.build(id);
    expect(JSON.stringify(data)).toContain('"ageCheck":{"status":"check_required","reason":"age_band"');
    expect(JSON.stringify(data)).not.toMatch(/sessionId|"ref"/);
  });
});
