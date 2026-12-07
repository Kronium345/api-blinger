import { loadConfig } from '../src/config/index.js';
import { createDatabase } from '../src/database/mongo.js';
import { createModels } from '../src/database/models.js';
import { createLogger } from '../src/lib/logger.js';

// Lists members flagged at the top of the ghosting ladder (plan 13): member id, lapse count and dates
// only. Any suspension or deletion is a person's decision, with an appeal, never automatic.
// Usage: npm run ghosting:flags
const NL = String.fromCharCode(10);
const config = loadConfig();
const logger = createLogger({ level: 'warn' });
const database = createDatabase(config.mongo, logger);
await database.connect();
const models = createModels(database.connection);
const rows = await models.GhostingReview.find({})
  .sort({ flaggedAt: 1 })
  .lean<{ _id: string; flaggedAt: Date; lapses: number; lastLapseAt: Date }[]>();
process.stdout.write(`${rows.length} flagged` + NL);
for (const r of rows) {
  process.stdout.write(
    `${r._id}  lapses ${r.lapses}  flagged ${r.flaggedAt.toISOString()}  last lapse ${r.lastLapseAt.toISOString()}` +
      NL,
  );
}
await database.disconnect();
