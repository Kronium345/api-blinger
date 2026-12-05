import { loadConfig } from '../src/config/index.js';
import { createProviders, createServices } from '../src/container.js';
import { createDatabase } from '../src/database/mongo.js';
import { systemClock } from '../src/lib/clock.js';
import { createLogger } from '../src/lib/logger.js';

// Checks every photo uploaded before the main photo face check (plan 12), one at a time, then moves
// a member's first photo of just them into slot 1 where the current main photo isn't. Safe to re-run.
// Usage: npm run photos:check-faces
const config = loadConfig();
const logger = createLogger({ level: 'info' });
if (!config.photos.faceCheck.enabled) {
  logger.warn('FACE_CHECK is off: nothing to do');
  process.exit(0);
}
const database = createDatabase(config.mongo, logger);
await database.connect();
const services = createServices({
  config,
  connection: database.connection,
  providers: createProviders(config),
  clock: systemClock,
  logger,
});
const result = await services.photos.checkUnchecked();
logger.info(result, 'Face check backfill finished');
await database.disconnect();
