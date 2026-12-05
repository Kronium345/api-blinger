import { MongoMemoryReplSet } from 'mongodb-memory-server';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createApp } from '../../src/app.js';
import { createProviders, createServices } from '../../src/container.js';
import { createDatabase, type Database } from '../../src/database/mongo.js';
import { createModels, syncIndexes } from '../../src/database/models.js';
import { fixedClock } from '../../src/lib/clock.js';
import { AGREEMENT_VERSION } from '../../src/modules/profiles/profile-options.js';
import { captureLogger, testConfig } from '../helpers/test-app.js';

/**
 * Onboarding and profile editing against a real MongoDB replica set. FICTIONAL people only.
 * The clock is fixed at 2026-01-15, so a 2008-01-16 birth date is 17 and 2008-01-15 is 18.
 */
let replSet: MongoMemoryReplSet | undefined;
let database: Database;
let uri: string;

beforeAll(async () => {
  if (process.env.MONGODB_TEST_URI) {
    uri = process.env.MONGODB_TEST_URI.replace(/\/[^/?]*(\?|$)/, '/blinger_profiles_test$1');
  } else {
    replSet = await MongoMemoryReplSet.create({ replSet: { count: 1, storageEngine: 'wiredTiger' } });
    uri = replSet.getUri('blinger_profiles_test');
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
  const providers = createProviders(config, clock);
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
  return { app, services, logLines: lines };
}

type App = ReturnType<typeof makeApp>['app'];
const as = (subject: string) => ({ Authorization: `Bearer mock:${subject}` });
const key = (() => {
  let n = 0;
  return () => ({ 'Idempotency-Key': `profile-key-${++n}-abcdef` });
})();

const valid = {
  displayName: 'Ada',
  birthDate: '1996-04-20',
  areaId: 'leeds',
  goals: ['long-term'],
  gender: 'woman',
  showMe: 'everyone',
  interests: ['Cooking', 'hiking', 'Live music'],
  customInterests: ['Afrobeats'],
  bio: 'Fictional test member who likes long walks.',
  prompt: { questionId: 'perfect-sunday', answer: 'Market, lunch, a gig.' },
  acceptAgreementVersion: AGREEMENT_VERSION,
};

const put = (app: App, subject: string, body: Record<string, unknown>) =>
  request(app).put('/api/v1/profiles/me').set(as(subject)).send(body);

async function idOf(app: App, subject: string) {
  return (await request(app).get('/api/v1/users/me').set(as(subject)).expect(200)).body.data as {
    id: string;
    status: string;
    onboarding: { profileComplete: boolean };
    eligibility: { adult: string };
  };
}

describe('onboarding', () => {
  it('serves the options', async () => {
    const { app } = makeApp();
    const res = await request(app).get('/api/v1/profiles/options').set(as('fictional-ada')).expect(200);
    expect(res.body.data.agreementVersion).toBe(AGREEMENT_VERSION);
    expect(res.body.data.areas.length).toBeGreaterThan(50);
    expect(res.body.data.limits.interests).toEqual({ min: 3, max: 10 });
  });

  it('refuses discovery and likes until the profile is finished, then activates the account', async () => {
    const { app, services } = makeApp();
    let res = await request(app).get('/api/v1/discovery').set(as('fictional-ada')).expect(409);
    expect(res.body.error.code).toBe('PROFILE_REQUIRED');
    res = await request(app)
      .post('/api/v1/likes')
      .set(as('fictional-ada'))
      .set(key())
      .send({ targetId: 'x', action: 'like' })
      .expect(409);
    expect(res.body.error.code).toBe('PROFILE_REQUIRED');
    res = await request(app).get('/api/v1/profiles/me').set(as('fictional-ada')).expect(404);
    expect(res.body.error.code).toBe('PROFILE_NOT_FOUND');
    expect((await idOf(app, 'fictional-ada')).status).toBe('pending');

    res = await put(app, 'fictional-ada', valid).expect(200);
    expect(res.headers['cache-control']).toBe('no-store');
    expect(res.body.data).toMatchObject({
      displayName: 'Ada',
      birthDate: '1996-04-20',
      age: 29,
      areaId: 'leeds',
      areaLabel: 'Leeds',
      interests: ['Cooking', 'Hiking', 'Live music'],
      customInterests: ['Afrobeats'],
      prompt: { questionId: 'perfect-sunday', question: 'A perfect Sunday looks like…' },
      agreementVersion: AGREEMENT_VERSION,
    });
    const me = await idOf(app, 'fictional-ada');
    expect(me).toMatchObject({ status: 'active', onboarding: { profileComplete: true } });
    expect(await services.models.Agreement.countDocuments({ userId: me.id })).toBe(1);
    await request(app).get('/api/v1/discovery').set(as('fictional-ada')).expect(200);
  });

  it('shows others the age and area only, never the birth date', async () => {
    const { app } = makeApp();
    await put(app, 'fictional-ada', valid).expect(200);
    await put(app, 'fictional-bo', { ...valid, displayName: 'Bo', birthDate: '1990-01-15' }).expect(200);
    const res = await request(app).get('/api/v1/discovery').set(as('fictional-bo')).expect(200);
    const [ada] = res.body.data.items as Record<string, unknown>[];
    expect(ada).toMatchObject({ displayName: 'Ada', age: 29, areaLabel: 'Leeds' });
    expect(ada!.interests).toEqual(['Cooking', 'Hiking', 'Live music', 'Afrobeats']);
    expect(JSON.stringify(res.body)).not.toContain('1996');
    expect(ada).not.toHaveProperty('birthDate');
    expect(ada).not.toHaveProperty('areaId');
  });

  it('needs the current Terms on creation', async () => {
    const { app } = makeApp();
    let res = await put(app, 'fictional-ada', { ...valid, acceptAgreementVersion: undefined }).expect(409);
    expect(res.body.error).toMatchObject({
      code: 'AGREEMENT_REQUIRED',
      details: { version: AGREEMENT_VERSION },
    });
    res = await put(app, 'fictional-ada', { ...valid, acceptAgreementVersion: '2000-01-01' }).expect(409);
    expect(res.body.error.code).toBe('AGREEMENT_REQUIRED');
  });

  it('refuses under-18s and keeps refusing them, even with a different date', async () => {
    const { app } = makeApp();
    let res = await put(app, 'fictional-kid', { ...valid, birthDate: '2008-01-16' }).expect(403);
    expect(res.body.error.code).toBe('UNDERAGE');
    expect((await idOf(app, 'fictional-kid')).eligibility.adult).toBe('failed');
    res = await put(app, 'fictional-kid', { ...valid, birthDate: '1990-01-01' }).expect(403);
    expect(res.body.error.code).toBe('UNDERAGE');
    res = await request(app).get('/api/v1/profiles/me').set(as('fictional-kid')).expect(403);
    expect(res.body.error.code).toBe('UNDERAGE');
    expect((await idOf(app, 'fictional-kid')).status).toBe('pending');
  });

  it('checks the birth date at the birthday step and locks out under-18s', async () => {
    const { app } = makeApp();
    const check = (subject: string, birthDate: string) =>
      request(app).post('/api/v1/profiles/me/age-check').set(as(subject)).send({ birthDate });
    await check('fictional-ada', '1996-04-20').expect(204);
    await check('fictional-ada', '1999-02-30').expect(400);
    expect((await check('fictional-kid', '2008-01-16').expect(403)).body.error.code).toBe('UNDERAGE');
    expect((await check('fictional-kid', '1990-01-01').expect(403)).body.error.code).toBe('UNDERAGE');
    expect((await put(app, 'fictional-kid', valid).expect(403)).body.error.code).toBe('UNDERAGE');
  });

  it('accepts someone turning 18 today', async () => {
    const { app } = makeApp();
    const res = await put(app, 'fictional-new', { ...valid, birthDate: '2008-01-15' }).expect(200);
    expect(res.body.data.age).toBe(18);
  });

  it('rejects impossible and future dates', async () => {
    const { app } = makeApp();
    for (const birthDate of ['1999-02-30', '2027-01-01', '1890-01-01']) {
      const res = await put(app, 'fictional-ada', { ...valid, birthDate }).expect(400);
      expect(res.body.error.code).toBe('VALIDATION_ERROR');
    }
  });
});

describe('editing', () => {
  it('locks the birth date but lets everything else change', async () => {
    const { app } = makeApp();
    await put(app, 'fictional-ada', valid).expect(200);
    let res = await put(app, 'fictional-ada', { ...valid, birthDate: '1990-01-01' }).expect(400);
    expect(res.body.error.code).toBe('DOB_LOCKED');
    const { birthDate: _b, acceptAgreementVersion: _a, ...edit } = valid;
    res = await put(app, 'fictional-ada', {
      ...edit,
      displayName: 'Ada Lovelace',
      prompt: null,
      areaId: 'york',
    }).expect(200);
    expect(res.body.data).toMatchObject({
      displayName: 'Ada Lovelace',
      birthDate: '1996-04-20',
      prompt: null,
      areaLabel: 'York',
    });
  });

  it('refuses contact details, blocked words and bad interests', async () => {
    const { app } = makeApp();
    const cases: [Record<string, unknown>, string][] = [
      [{ bio: 'Text me on 07700 900123' }, 'INVALID_TEXT'],
      [{ bio: 'Find me on snapchat' }, 'INVALID_TEXT'],
      [{ prompt: { questionId: 'ask-me', answer: 'see www.example.test' } }, 'INVALID_TEXT'],
      [{ customInterests: ['visit example.com'] }, 'INVALID_INTEREST'],
      [{ interests: ['Cooking', 'Hiking', 'Underwater basket weaving'] }, 'INVALID_INTEREST'],
      [{ interests: ['Cooking'], customInterests: [] }, 'VALIDATION_ERROR'],
      [{ areaId: 'atlantis' }, 'VALIDATION_ERROR'],
      [{ displayName: 'Ada_99' }, 'VALIDATION_ERROR'],
      [{ isFixture: true }, 'VALIDATION_ERROR'],
      [{ birthDate: undefined }, 'VALIDATION_ERROR'],
    ];
    for (const [change, code] of cases) {
      const res = await put(app, 'fictional-ada', { ...valid, ...change }).expect(400);
      expect(res.body.error.code, JSON.stringify(change)).toBe(code);
    }
  });

  it('deletes the profile and agreements with the account', async () => {
    const { app, services } = makeApp();
    await put(app, 'fictional-ada', valid).expect(200);
    const { id } = await idOf(app, 'fictional-ada');
    await request(app).delete('/api/v1/users/me').set(as('fictional-ada:fresh')).expect(202);
    await services.worker.drain();
    expect(await services.models.Profile.countDocuments({ _id: id })).toBe(0);
    expect(await services.models.Agreement.countDocuments({ userId: id })).toBe(0);
  });
});

describe('self-identification and consent', () => {
  const save = (app: App, subject: string, body: Record<string, unknown>) =>
    request(app).put('/api/v1/me/self-identification').set(as(subject)).send(body);

  it('is optional, saved only with consent, readable only by its owner, and deleted on withdrawal', async () => {
    const { app, services } = makeApp();
    await put(app, 'fictional-ada', valid).expect(200);
    const { id } = await idOf(app, 'fictional-ada');

    let res = await request(app).get('/api/v1/me/self-identification').set(as('fictional-ada')).expect(200);
    expect(res.headers['cache-control']).toBe('no-store');
    expect(res.body.data).toMatchObject({ answer: null, options: ['black', 'redhead'] });
    const { consentVersion } = res.body.data as { consentVersion: string };

    res = await save(app, 'fictional-ada', { identities: ['black'], consentVersion: '1999-01-01' }).expect(
      409,
    );
    expect(res.body.error.code).toBe('CONSENT_OUTDATED');
    await save(app, 'fictional-ada', { identities: [], consentVersion }).expect(400);
    await save(app, 'fictional-ada', { identities: ['brunette'], consentVersion }).expect(400);
    expect(await services.models.SelfIdentification.countDocuments()).toBe(0);

    res = await save(app, 'fictional-ada', { identities: ['black', 'redhead'], consentVersion }).expect(200);
    expect(res.body.data.answer.identities).toEqual(['black', 'redhead']);
    await save(app, 'fictional-ada', { identities: ['redhead'], consentVersion }).expect(200);
    let consents = (await request(app).get('/api/v1/me/consents').set(as('fictional-ada')).expect(200)).body
      .data.items as { withdrawnAt: string | null }[];
    expect(consents).toHaveLength(1);

    // Another member sees nothing of it, anywhere.
    await put(app, 'fictional-bo', { ...valid, displayName: 'Bo' }).expect(200);
    res = await request(app).get('/api/v1/me/self-identification').set(as('fictional-bo')).expect(200);
    expect(res.body.data.answer).toBeNull();
    res = await request(app).get('/api/v1/discovery').set(as('fictional-bo')).expect(200);
    expect(JSON.stringify(res.body)).not.toMatch(/redhead|black|identit/i);

    await request(app).delete('/api/v1/me/self-identification').set(as('fictional-ada')).expect(204);
    expect(await services.models.SelfIdentification.countDocuments({ _id: id })).toBe(0);
    consents = (await request(app).get('/api/v1/me/consents').set(as('fictional-ada')).expect(200)).body.data
      .items;
    expect(consents).toHaveLength(1);
    expect(consents[0]!.withdrawnAt).toBe('2026-01-15T12:00:00.000Z');
    // Withdrawing again is harmless; saving again needs a fresh consent.
    await request(app).delete('/api/v1/me/self-identification').set(as('fictional-ada')).expect(204);
    await save(app, 'fictional-ada', { identities: ['black'], consentVersion }).expect(200);
    consents = (await request(app).get('/api/v1/me/consents').set(as('fictional-ada')).expect(200)).body.data
      .items;
    expect(consents).toHaveLength(2);
  });

  it('never logs the answer', async () => {
    const { app, logLines } = makeApp();
    const { consentVersion } = (
      await request(app).get('/api/v1/me/self-identification').set(as('fictional-ada')).expect(200)
    ).body.data as { consentVersion: string };
    await save(app, 'fictional-ada', { identities: ['redhead'], consentVersion }).expect(200);
    await save(app, 'fictional-ada', { identities: ['redhead'], consentVersion, extra: 1 }).expect(400);
    expect(logLines.join('\n')).not.toContain('redhead');
  });

  it('deletes the answer when deletion is requested and the consents when it completes', async () => {
    const { app, services } = makeApp();
    const { id } = await idOf(app, 'fictional-ada');
    const { consentVersion } = (
      await request(app).get('/api/v1/me/self-identification').set(as('fictional-ada')).expect(200)
    ).body.data as { consentVersion: string };
    await save(app, 'fictional-ada', { identities: ['black'], consentVersion }).expect(200);
    await request(app).delete('/api/v1/users/me').set(as('fictional-ada:fresh')).expect(202);
    expect(await services.models.SelfIdentification.countDocuments({ _id: id })).toBe(0);
    await services.worker.drain();
    expect(await services.models.Consent.countDocuments({ userId: id })).toBe(0);
  });
});
