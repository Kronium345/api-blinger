import { loadConfig } from '../src/config/index.js';
import { createDatabase } from '../src/database/mongo.js';
import { createModels, syncIndexes } from '../src/database/models.js';
import { createLogger } from '../src/lib/logger.js';

// Creates collections and indexes explicitly (production runs with autoIndex off). Never drops indexes.
const config = loadConfig();
const logger = createLogger({ level: 'info' });
const database = createDatabase({ ...config.mongo, autoIndex: false }, logger);
await database.connect();
await syncIndexes(createModels(database.connection));
logger.info('Indexes are in place');
await database.disconnect();
