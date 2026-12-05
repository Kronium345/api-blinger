import { loadConfig } from '../src/config/index.js';
import { createDatabase } from '../src/database/mongo.js';
import { createModels } from '../src/database/models.js';
import { createLogger } from '../src/lib/logger.js';

// Takes a photo down straight away (status hidden; files kept), until moderation tools exist.
// Usage: npm run photos:hide -- <photoId> [<photoId> ...]
const ids = process.argv.slice(2);
if (ids.length === 0) {
  process.stderr.write('Usage: npm run photos:hide -- <photoId> [<photoId> ...]' + String.fromCharCode(10));
  process.exit(1);
}
const config = loadConfig();
const logger = createLogger({ level: 'info' });
const database = createDatabase(config.mongo, logger);
await database.connect();
const { Photo } = createModels(database.connection);
for (const id of ids) {
  const result = await Photo.updateOne({ _id: id }, { $set: { status: 'hidden' } });
  logger.info({ photoId: id, found: result.matchedCount === 1 }, 'Photo hidden by an operator');
}
await database.disconnect();
