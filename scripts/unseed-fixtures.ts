import { trusted } from 'mongoose';
import { loadConfig } from '../src/config/index.js';
import { createDatabase } from '../src/database/mongo.js';
import { createModels } from '../src/database/models.js';
import { createLogger } from '../src/lib/logger.js';

/**
 * Removes every FICTIONAL fixture (users `fixture-*` with providerIssuer `fixture`, and profiles
 * marked isFixture) and what is linked to them: likes, passes, matches, messages and icebreaker
 * answers. Part of the launch switch (docs/release-urls.md). Real members are never touched.
 *
 *   npm run db:unseed
 */
const config = loadConfig();
const logger = createLogger({ level: 'info' });
const database = createDatabase(config.mongo, logger);
await database.connect();
const models = createModels(database.connection);

const fixtureUsers = await models.User.find({ providerIssuer: 'fixture' }, '_id')
  .select('+providerIssuer')
  .lean<{ _id: string }[]>();
const fixtureProfiles = await models.Profile.find(
  { isFixture: true, _id: trusted({ $regex: /^fixture-/ }) },
  '_id',
).lean<{ _id: string }[]>();
const ids = [...new Set([...fixtureUsers, ...fixtureProfiles].map((d) => d._id))];
const inIds = trusted({ $in: ids });

const matches = await models.Match.find({ $or: [{ userA: inIds }, { userB: inIds }] }, '_id').lean<
  { _id: string }[]
>();
const matchIds = trusted({ $in: matches.map((m) => m._id) });
const removed = {
  messages: (await models.Message.deleteMany({ matchId: matchIds })).deletedCount,
  icebreakers: (await models.IcebreakerResponse.deleteMany({ matchId: matchIds })).deletedCount,
  matches: (await models.Match.deleteMany({ _id: matchIds })).deletedCount,
  decisions: (await models.Decision.deleteMany({ $or: [{ actorId: inIds }, { targetId: inIds }] }))
    .deletedCount,
  profiles: (await models.Profile.deleteMany({ _id: inIds, isFixture: true })).deletedCount,
  users: (await models.User.deleteMany({ _id: inIds, providerIssuer: 'fixture' })).deletedCount,
};
logger.info(removed, 'FICTIONAL fixtures removed');
await database.disconnect();
