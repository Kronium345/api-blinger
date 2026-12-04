import { MongoMemoryReplSet } from 'mongodb-memory-server';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../../src/app.js';
import { createProviders, createServices } from '../../src/container.js';
import { createDatabase, type Database } from '../../src/database/mongo.js';
import { systemClock } from '../../src/lib/clock.js';
import { captureLogger, testConfig } from '../helpers/test-app.js';

/**
 * Runs against a real single-node replica set (needed for transactions): an in-memory one by default,
 * or MONGODB_TEST_URI (e.g. the docker compose Mongo) if set. Never point this at shared data.
 */
let replSet: MongoMemoryReplSet | undefined;
let uri: string;
let database: Database;

beforeAll(async () => {
  if (process.env.MONGODB_TEST_URI) {
    uri = process.env.MONGODB_TEST_URI;
  } else {
    replSet = await MongoMemoryReplSet.create({ replSet: { count: 1, storageEngine: 'wiredTiger' } });
    uri = replSet.getUri('blinger_integration_test');
  }
  database = createDatabase(
    { uri, serverSelectionTimeoutMs: 10_000, autoIndex: true },
    captureLogger().logger,
  );
  await database.connect();
});

afterAll(async () => {
  await database.connection.dropDatabase().catch(() => undefined);
  await database.disconnect();
  await replSet?.stop();
});

describe('MongoDB connection layer', () => {
  it('connects and pings', async () => {
    expect(database.isConnected()).toBe(true);
    expect(await database.ping()).toBe(true);
  });

  it('supports multi-document transactions (replica set)', async () => {
    const collection = database.connection.collection('phase1_txn_probe');
    await collection.insertOne({ fixture: 'fictional', n: 0 });
    const session = await database.connection.startSession();
    try {
      await session.withTransaction(async () => {
        await collection.updateOne({ fixture: 'fictional' }, { $inc: { n: 1 } }, { session });
        await collection.insertOne({ fixture: 'fictional-2' }, { session });
      });
    } finally {
      await session.endSession();
    }
    expect((await collection.findOne({ fixture: 'fictional' }))?.n).toBe(1);
    expect(await collection.countDocuments()).toBe(2);
  });

  it('serves readiness from the real database and reports down after disconnect', async () => {
    const config = testConfig({ MONGODB_URI: uri });
    const logger = captureLogger().logger;
    const providers = createProviders(config);
    const app = createApp({
      config,
      logger,
      clock: systemClock,
      database,
      providers,
      services: createServices({
        config,
        connection: database.connection,
        providers,
        clock: systemClock,
        logger,
      }),
      runtime: { shuttingDown: false },
    });
    await request(app).get('/health/ready').expect(200);

    await database.disconnect();
    expect(await database.ping()).toBe(false);
    await request(app).get('/health/ready').expect(503);

    await database.connect();
    await request(app).get('/health/ready').expect(200);
  });
});
