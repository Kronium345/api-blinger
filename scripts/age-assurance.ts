import { loadConfig } from '../src/config/index.js';
import { createProviders, createServices } from '../src/container.js';
import { createDatabase } from '../src/database/mongo.js';
import { systemClock } from '../src/lib/clock.js';
import { createLogger } from '../src/lib/logger.js';

// Age assurance (plan 22) maintenance, against the database in MONGODB_URI.
//   npm run age:reassess      run the rules for every active or suspended member (after a deploy, or when
//                             AGE_ASSURANCE_MODE or AGE_CHECK_UNDER changes)
//   npm run age:pass-review   mark the App Review account (REVIEW_EMAIL) as passed
const command = process.argv[2];
const out = (line: string) => process.stdout.write(`${line}\n`);

const config = loadConfig();
const logger = createLogger({ level: 'error' });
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
try {
  if (command === 'reassess') {
    if (config.ageAssurance.mode === 'off') out('AGE_ASSURANCE_MODE=off: nothing to do.');
    const counts = await services.ageAssurance.reassessAll();
    out(
      Object.entries(counts)
        .map(([status, n]) => `${status}: ${n}`)
        .join('\n') || 'No members.',
    );
  } else if (command === 'pass-review') {
    const email = config.mail.reviewEmail;
    if (!email) throw new Error('REVIEW_EMAIL is not set.');
    const done = await services.ageAssurance.passAccount(email);
    out(done ? 'The review account is marked as passed.' : 'The review account has not signed in yet.');
  } else {
    out('Usage: npm run age:reassess | npm run age:pass-review');
    process.exitCode = 1;
  }
} catch (error) {
  process.exitCode = 1;
  process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
} finally {
  await database.disconnect();
}
