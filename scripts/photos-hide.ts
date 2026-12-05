import { loadConfig } from '../src/config/index.js';
import { createProviders, createServices } from '../src/container.js';
import { createDatabase } from '../src/database/mongo.js';
import { systemClock } from '../src/lib/clock.js';
import { createLogger } from '../src/lib/logger.js';

// Takes a photo down straight away (status hidden; files kept), until moderation tools exist. If it was
// the main photo, the member's first photo of just them moves to slot 1 (plan 12).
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
const services = createServices({
  config,
  connection: database.connection,
  providers: createProviders(config),
  clock: systemClock,
  logger,
  faceCounter: null, // hiding never needs to count faces
});
for (const id of ids) {
  try {
    await services.photos.hide(id);
  } catch {
    logger.info({ photoId: id, found: false }, 'Photo not found');
  }
}
await database.disconnect();
