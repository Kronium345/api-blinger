import { MongoMemoryReplSet } from 'mongodb-memory-server';
import sharp from 'sharp';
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
 * Profile photos against a real MongoDB replica set with GridFS. FICTIONAL members and generated
 * flat-colour test images only (no faces, no real photos).
 */

let replSet: MongoMemoryReplSet | undefined;
let database: Database;
let uri: string;

beforeAll(async () => {
  if (process.env.MONGODB_TEST_URI) {
    uri = process.env.MONGODB_TEST_URI.replace(/\/[^/?]*(\?|$)/, '/blinger_photos_test$1');
  } else {
    replSet = await MongoMemoryReplSet.create({ replSet: { count: 1, storageEngine: 'wiredTiger' } });
    uri = replSet.getUri('blinger_photos_test');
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
  return { app, clock, services, logLines: lines };
}
type Ctx = ReturnType<typeof makeApp>;
type App = Ctx['app'];
interface Session {
  accessToken: string;
}
const bearer = (s: Session) => ({ Authorization: `Bearer ${s.accessToken}` });
let keyCounter = 0;
const key = () => ({ 'Idempotency-Key': `photo-key-${++keyCounter}-abcdef` });

async function member(ctx: Ctx, name: string) {
  const res = await request(ctx.app)
    .post('/api/v1/auth/google')
    .send({ idToken: `mock:google:${name}` })
    .expect(200);
  const session = res.body.data as Session & { userId: string };
  const id = session.userId;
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
      isFixture: true,
    },
  ]);
  return { session, id };
}

/** A flat-colour JPEG with GPS metadata, so the test can check it is removed. */
const testJpeg = (width = 900, height = 1200) =>
  sharp({ create: { width, height, channels: 3, background: { r: 160, g: 80, b: 40 } } })
    .withExif({ IFD3: { GPSLatitudeRef: 'N', GPSLatitude: '51/1 30/1 0/1' } })
    .jpeg()
    .toBuffer();

let defaultJpeg: Buffer;
beforeAll(async () => {
  defaultJpeg = await testJpeg();
});

const upload = (app: App, s: Session, bytes?: Buffer, headers = key()) =>
  request(app)
    .post('/api/v1/profiles/me/photos')
    .set(bearer(s))
    .set(headers)
    .attach('photo', bytes ?? defaultJpeg, { filename: 'test.jpg', contentType: 'image/jpeg' });

type Ref = { id: string; url: string; thumbUrl: string; alt: string };
const discover = async (app: App, s: Session) =>
  (await request(app).get('/api/v1/discovery').set(bearer(s)).expect(200)).body.data.items as {
    id: string;
    photos: Ref[];
  }[];
const fetchImage = (app: App, path: string) =>
  request(app)
    .get(path)
    .buffer(true)
    .parse((res, done) => {
      const chunks: Buffer[] = [];
      res.on('data', (c: Buffer) => chunks.push(c));
      res.on('end', () => {
        done(null, Buffer.concat(chunks));
      });
    });

describe('profile photos', () => {
  it('uploads, re-encodes without metadata, and serves signed URLs to other members only', async () => {
    const ctx = makeApp();
    const ada = await member(ctx, 'ada');
    const bo = await member(ctx, 'bo');
    const res = await upload(ctx.app, ada.session).expect(201);
    expect(res.body.data).toMatchObject({
      status: 'visible',
      alt: 'Photo 1 of ada',
      width: 900,
      height: 1200,
    });

    const card = (await discover(ctx.app, bo.session)).find((p) => p.id === ada.id)!;
    expect(card.photos).toHaveLength(1);
    const image = await fetchImage(ctx.app, card.photos[0]!.url).expect(200);
    expect(image.headers['content-type']).toBe('image/jpeg');
    expect(image.headers['cache-control']).toBe('private, max-age=3600');
    const meta = await sharp(image.body as Buffer).metadata();
    expect(meta.exif).toBeUndefined();
    expect([meta.width, meta.height]).toEqual([900, 1200]); // never enlarged
    const thumb = await fetchImage(ctx.app, card.photos[0]!.thumbUrl).expect(200);
    expect((await sharp(thumb.body as Buffer).metadata()).width).toBe(400);

    // Tampered, or signed for someone else: refused.
    await fetchImage(
      ctx.app,
      card.photos[0]!.url.replace(/sig=[^&]+/, 'sig=abcdefghijklmnopqrstuvwxyz0123'),
    ).expect(403);
    await fetchImage(ctx.app, card.photos[0]!.url.replace(`v=${bo.id}`, `v=${ada.id}`)).expect(403);
    expect(ctx.logLines.join('\n')).not.toMatch(/sig=/);
  });

  it('expires links after about an hour', async () => {
    const ctx = makeApp();
    const ada = await member(ctx, 'ada');
    const bo = await member(ctx, 'bo');
    await upload(ctx.app, ada.session).expect(201);
    const url = (await discover(ctx.app, bo.session))[0]!.photos[0]!.url;
    ctx.clock.set('2026-01-15T13:30:00Z');
    await fetchImage(ctx.app, url).expect(403);
  });

  it('allows 6 photos, refuses non-images and other types, and stores a retried upload once', async () => {
    const ctx = makeApp();
    const ada = await member(ctx, 'ada');
    const retryKey = key();
    const first = await upload(ctx.app, ada.session, undefined, retryKey).expect(201);
    const again = await upload(ctx.app, ada.session, undefined, retryKey).expect(201);
    expect(again.body.data.id).toBe(first.body.data.id);
    for (let i = 0; i < 5; i++) await upload(ctx.app, ada.session).expect(201);
    expect((await upload(ctx.app, ada.session).expect(409)).body.error.code).toBe('PHOTO_LIMIT');

    const fresh = await member(ctx, 'bo');
    const notImage = await upload(ctx.app, fresh.session, Buffer.from('not an image at all')).expect(400);
    expect(notImage.body.error.code).toBe('INVALID_IMAGE');
    const tiny = await upload(ctx.app, fresh.session, await testJpeg(200, 200)).expect(400);
    expect(tiny.body.error.code).toBe('IMAGE_TOO_SMALL');
    await request(ctx.app)
      .post('/api/v1/profiles/me/photos')
      .set(bearer(fresh.session))
      .set(key())
      .attach('photo', Buffer.from('hello'), { filename: 'a.txt', contentType: 'text/plain' })
      .expect(415);
    await request(ctx.app)
      .post('/api/v1/profiles/me/photos')
      .set(bearer(fresh.session))
      .attach('photo', await testJpeg(), {
        filename: 'a.jpg',
        contentType: 'image/jpeg',
      })
      .expect(400); // no Idempotency-Key
  });

  it('reorders and deletes; the first photo leads the card', async () => {
    const ctx = makeApp();
    const ada = await member(ctx, 'ada');
    const bo = await member(ctx, 'bo');
    const a = (await upload(ctx.app, ada.session).expect(201)).body.data.id as string;
    const b = (await upload(ctx.app, ada.session).expect(201)).body.data.id as string;
    const order = await request(ctx.app)
      .put('/api/v1/profiles/me/photos/order')
      .set(bearer(ada.session))
      .send({ photoIds: [b, a] })
      .expect(200);
    expect((order.body.data.items as Ref[]).map((p) => p.id)).toEqual([b, a]);
    await request(ctx.app)
      .put('/api/v1/profiles/me/photos/order')
      .set(bearer(ada.session))
      .send({ photoIds: [b] })
      .expect(400);
    expect((await discover(ctx.app, bo.session))[0]!.photos.map((p) => p.id)).toEqual([b, a]);

    const oldUrl = (await discover(ctx.app, bo.session))[0]!.photos[0]!.url;
    await request(ctx.app).delete(`/api/v1/profiles/me/photos/${b}`).set(bearer(ada.session)).expect(204);
    await fetchImage(ctx.app, oldUrl).expect(404);
    const mine = await request(ctx.app)
      .get('/api/v1/profiles/me/photos')
      .set(bearer(ada.session))
      .expect(200);
    expect((mine.body.data.items as Ref[]).map((p) => p.id)).toEqual([a]);
    expect(await database.connection.db!.collection('photos.files').countDocuments()).toBe(2);
  });

  it('a block stops old links working', async () => {
    const ctx = makeApp();
    const ada = await member(ctx, 'ada');
    const bo = await member(ctx, 'bo');
    await upload(ctx.app, ada.session).expect(201);
    const url = (await discover(ctx.app, bo.session))[0]!.photos[0]!.url;
    await request(ctx.app)
      .post('/api/v1/blocks')
      .set(bearer(ada.session))
      .send({ targetId: bo.id })
      .expect(201);
    await fetchImage(ctx.app, url).expect(404);
  });

  it('a report keeps the photos as evidence; account deletion removes the rest', async () => {
    const ctx = makeApp();
    const ada = await member(ctx, 'ada');
    const bo = await member(ctx, 'bo');
    const photoId = (await upload(ctx.app, ada.session).expect(201)).body.data.id as string;
    await request(ctx.app)
      .post('/api/v1/reports')
      .set(bearer(bo.session))
      .send({ targetId: ada.id, reason: 'inappropriate-content' })
      .expect(201);
    const report = await ctx.services.models.Report.findOne({ reporterId: bo.id }).lean<{
      evidence?: { photoIds?: string[] };
    }>();
    expect(report?.evidence?.photoIds).toEqual([photoId]);

    // The owner deletes it: hidden and kept (files stay) because it is evidence.
    await request(ctx.app)
      .delete(`/api/v1/profiles/me/photos/${photoId}`)
      .set(bearer(ada.session))
      .expect(204);
    expect(await database.connection.db!.collection('photos.files').countDocuments()).toBe(2);
    expect(await ctx.services.models.Photo.countDocuments({ _id: photoId, status: 'hidden' })).toBe(1);

    const cy = await member(ctx, 'cy');
    await upload(ctx.app, cy.session).expect(201);
    await ctx.services.photos.deleteAllFor(cy.id);
    expect(await ctx.services.models.Photo.countDocuments({ ownerId: cy.id })).toBe(0);
    expect(await database.connection.db!.collection('photos.files').countDocuments()).toBe(2);
  });

  it('needs a finished profile', async () => {
    const ctx = makeApp();
    const res = await request(ctx.app)
      .post('/api/v1/auth/google')
      .send({ idToken: 'mock:google:newbie' })
      .expect(200);
    const s = res.body.data as Session;
    expect((await upload(ctx.app, s).expect(409)).body.error.code).toBe('PROFILE_REQUIRED');
  });
});
