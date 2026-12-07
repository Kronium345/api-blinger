import { loadConfig } from '../src/config/index.js';
import { createProviders, createServices } from '../src/container.js';
import { createDatabase } from '../src/database/mongo.js';
import { systemClock } from '../src/lib/clock.js';
import { createLogger } from '../src/lib/logger.js';

// Ends every active match past its deadline (plan 13) and records the lapses. The API already does
// this whenever a member's matches are read; this sweep catches matches neither member has opened.
// Safe to re-run at any time. Usage: npm run matches:expire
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
  faceCounter: null,
});
await services.expiry.start();
const result = await services.expiry.expireAll();
logger.info(result, 'Match expiry sweep finished');
await database.disconnect();
