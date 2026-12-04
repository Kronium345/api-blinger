import { loadConfig } from '../src/config/index.js';
import { createDatabase } from '../src/database/mongo.js';
import { createModels } from '../src/database/models.js';
import { createLogger } from '../src/lib/logger.js';

// Moves dead-lettered jobs back to pending so the worker retries them. Usage: npm run outbox:replay [jobType]
const config = loadConfig();
const logger = createLogger({ level: 'info' });
const database = createDatabase(config.mongo, logger);
await database.connect();
const type = process.argv[2];
const result = await createModels(database.connection).Outbox.updateMany(
  { status: 'dead', ...(type ? { type } : {}) },
  { $set: { status: 'pending', attempts: 0, availableAt: new Date() }, $unset: { lastError: 1 } },
);
logger.info({ replayed: result.modifiedCount, type: type ?? 'all' }, 'Dead-lettered jobs re-queued');
await database.disconnect();
