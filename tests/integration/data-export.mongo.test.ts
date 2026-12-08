import { unzipSync, strFromU8 } from 'fflate';
import { MongoMemoryReplSet } from 'mongodb-memory-server';
import { mongo } from 'mongoose';
import { Readable } from 'node:stream';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createApp } from '../../src/app.js';
import { createProviders, createServices } from '../../src/container.js';
import { createDatabase, type Database } from '../../src/database/mongo.js';
import { createModels, syncIndexes } from '../../src/database/models.js';
import { fixedClock } from '../../src/lib/clock.js';
import { canonicalPair } from '../../src/modules/matching/matching.model.js';
import { captureLogger, testConfig } from '../helpers/test-app.js';

/** Plan 17: "Download your data". FICTIONAL members, `mock:` identity tokens, invented content. */

let replSet: MongoMemoryReplSet | undefined;
let database: Database;
let uri: string;

beforeAll(async () => {
  if (process.env.MONGODB_TEST_URI) {
    uri = process.env.MONGODB_TEST_URI.replace(/\/[^/?]*(\?|$)/, '/blinger_export_test$1');
  } else {
    replSet = await MongoMemoryReplSet.create({ replSet: { count: 1, storageEngine: 'wiredTiger' } });
    uri = replSet.getUri('blinger_export_test');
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
  return { app, clock, services };
}
type Ctx = ReturnType<typeof makeApp>;

interface Session {
  accessToken: string;
  refreshToken: string;
}

const signIn = async (ctx: Ctx, name: string) =>
  (
    await request(ctx.app)
      .post('/api/v1/auth/google')
      .send({ idToken: `mock:google:${name}` })
      .expect(200)
  ).body.data as Session;
const bearer = (s: Session) => ({ Authorization: `Bearer ${s.accessToken}` });

async function member(ctx: Ctx, name: string) {
  const session = await signIn(ctx, name);
  const id = (
    (await request(ctx.app).get('/api/v1/users/me').set(bearer(session)).expect(200)).body.data as {
      id: string;
    }
  ).id;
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
      bio: `Fictional bio for ${name}.`,
    },
  ]);
  return { session, id };
}

function download(ctx: Ctx, s: Session) {
  return request(ctx.app)
    .get('/api/v1/users/me/export')
    .set(bearer(s))
    .buffer(true)
    .parse((res, done) => {
      const chunks: Buffer[] = [];
      res.on('data', (c: Buffer) => chunks.push(c));
      res.on('end', () => {
        done(null, Buffer.concat(chunks));
      });
    });
}

async function putPhoto(ctx: Ctx, ownerId: string, bytes: Buffer) {
  const bucket = new mongo.GridFSBucket(database.connection.db!, { bucketName: 'photos' });
  const upload = bucket.openUploadStream('fictional.jpg');
  await new Promise<void>((resolve, reject) => {
    Readable.from(bytes)
      .pipe(upload)
      .on('error', reject)
      .on('finish', () => {
        resolve();
      });
  });
  await ctx.services.models.Photo.create([
    {
      ownerId,
      position: 0,
      fullFileId: upload.id,
      thumbFileId: upload.id,
      width: 1600,
      height: 1600,
      bytes: bytes.length,
      status: 'visible',
      faceCheck: 'solo',
    },
  ]);
}

describe('GET /users/me/export', () => {
  it('returns a ZIP with data.json, README.txt and the photos, showing other members only by first name', async () => {
    const ctx = makeApp();
    const { models } = ctx.services;
    const ada = await member(ctx, 'FictionalAda');
    const ben = await member(ctx, 'FictionalBen');
    const cleo = await member(ctx, 'FictionalCleo');
    const jpeg = Buffer.from('FICTIONAL-JPEG-BYTES');
    await putPhoto(ctx, ada.id, jpeg);

    // Ada liked Ben; Ben liked Ada (a match); Cleo liked Ada (must not appear: Ada never sees who liked her).
    await models.Decision.create([
      { actorId: ada.id, targetId: ben.id, action: 'like' },
      { actorId: ben.id, targetId: ada.id, action: 'like' },
      { actorId: cleo.id, targetId: ada.id, action: 'like' },
      { actorId: ada.id, targetId: cleo.id, action: 'pass' },
    ]);
    const match = (
      await models.Match.create([
        { ...canonicalPair(ada.id, ben.id), lastActivityAt: new Date('2026-01-15T11:00:00Z') },
      ])
    )[0]!;
    await models.Message.create([
      {
        matchId: match._id,
        senderId: ada.id,
        clientId: 'c-1',
        body: 'Fictional hello from Ada',
        createdAt: new Date('2026-01-15T10:00:00Z'),
      },
      {
        matchId: match._id,
        senderId: ben.id,
        clientId: 'c-2',
        body: 'Fictional reply from Ben',
        createdAt: new Date('2026-01-15T10:05:00Z'),
      },
    ]);
    // Cleo reported Ada and a moderator warned her, with an internal note that must never be exported.
    await models.Report.create([{ reporterId: cleo.id, targetId: ada.id, reason: 'harassment' }]);
    await models.ModerationAction.create([
      {
        memberId: ada.id,
        kind: 'warn',
        category: 'harassment',
        moderator: 'fictional-moderator-name',
        note: 'INTERNAL NOTE never exported',
        expiresAt: new Date('2028-01-01T00:00:00Z'),
      },
    ]);
    await models.PushDevice.create([
      { _id: 'ExponentPushToken[FICTIONAL-TOKEN]', userId: ada.id, platform: 'android' },
    ]);

    const res = await download(ctx, ada.session).expect(200);
    expect(res.headers['content-type']).toBe('application/zip');
    expect(res.headers['content-disposition']).toBe('attachment; filename="blinger-data-2026-01-15.zip"');
    expect(res.headers['cache-control']).toBe('no-store');

    const files = unzipSync(new Uint8Array(res.body as Buffer));
    expect(Object.keys(files).sort()).toEqual(['README.txt', 'data.json', 'photos/1.jpg']);
    expect(Buffer.from(files['photos/1.jpg']!).equals(jpeg)).toBe(true);

    const text = strFromU8(files['data.json']!);
    const data = JSON.parse(text) as Record<string, unknown>;
    expect(data.account).toMatchObject({ id: ada.id, signInMethod: 'google', email: null, status: 'active' });
    expect(data.profile).toMatchObject({ name: 'FictionalAda', birthDate: '1995-06-01', showMe: 'everyone' });
    expect(data.photos).toEqual([
      expect.objectContaining({ file: 'photos/1.jpg', shownToOthers: true, mainPhotoCheck: 'solo' }),
    ]);
    expect(data.likesAndPasses).toEqual({
      likes: [{ name: 'FictionalBen', at: expect.any(String) }],
      passes: 1,
    });
    expect(data.matches).toEqual([
      expect.objectContaining({
        with: 'FictionalBen',
        messages: [
          { from: 'you', text: 'Fictional hello from Ada', sentAt: '2026-01-15T10:00:00.000Z' },
          { from: 'they', text: 'Fictional reply from Ben', sentAt: '2026-01-15T10:05:00.000Z' },
        ],
      }),
    ]);
    expect(data.moderation).toEqual([
      expect.objectContaining({ decision: 'warn', category: 'harassment', appeal: null }),
    ]);
    expect(data.reports).toEqual([]); // reports *about* Ada are never shown, only ones she made
    expect(data.notifications).toMatchObject({ devicesRegistered: 1 });

    // Nothing that identifies other members or the moderation process.
    for (const secret of [
      ben.id,
      cleo.id,
      'FictionalCleo',
      'fictional-moderator-name',
      'INTERNAL NOTE',
      'FICTIONAL-TOKEN',
      'billingId',
    ]) {
      expect(text).not.toContain(secret);
    }
  });

  it('needs a sign-in from the last 10 minutes', async () => {
    const ctx = makeApp();
    const ada = await member(ctx, 'FictionalAda');
    ctx.clock.set('2026-01-15T12:30:00Z');
    const refreshed = (
      await request(ctx.app)
        .post('/api/v1/auth/refresh')
        .send({ refreshToken: ada.session.refreshToken })
        .expect(200)
    ).body.data as Session;
    const res = await request(ctx.app).get('/api/v1/users/me/export').set(bearer(refreshed)).expect(401);
    expect(res.body.error.code).toBe('REAUTH_REQUIRED');
    // The refused attempt doesn't use up the hour.
    await download(ctx, await signIn(ctx, 'FictionalAda')).expect(200);
  });

  it('allows one export an hour, and works for suspended members', async () => {
    const ctx = makeApp();
    const ada = await member(ctx, 'FictionalAda');
    await ctx.services.models.User.updateOne({ _id: ada.id }, { $set: { status: 'suspended' } });
    await download(ctx, ada.session).expect(200);

    ctx.clock.set('2026-01-15T12:05:00Z');
    const again = await request(ctx.app)
      .get('/api/v1/users/me/export')
      .set(bearer(await signIn(ctx, 'FictionalAda')))
      .expect(429);
    expect(again.body.error.code).toBe('RATE_LIMITED');
    expect(again.body.error.message).toContain('Try again in 55 minutes');
    expect(again.headers['retry-after']).toBe(String(55 * 60));

    ctx.clock.set('2026-01-15T13:00:01Z');
    await download(ctx, await signIn(ctx, 'FictionalAda')).expect(200);
  });

  it('removes the export limit record when the account is deleted', async () => {
    const ctx = makeApp();
    const ada = await member(ctx, 'FictionalAda');
    await download(ctx, ada.session).expect(200);
    expect(await ctx.services.models.ExportRequest.countDocuments({ _id: ada.id })).toBe(1);
    await ctx.services.users.requestDeletion(ada.id);
    await ctx.services.users.processDeletion(ada.id);
    expect(await ctx.services.models.ExportRequest.countDocuments({ _id: ada.id })).toBe(0);
  });
});
