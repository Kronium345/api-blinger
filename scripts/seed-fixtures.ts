import { loadConfig } from '../src/config/index.js';
import { createDatabase } from '../src/database/mongo.js';
import { createModels } from '../src/database/models.js';
import { createLogger } from '../src/lib/logger.js';
import { AGREEMENT_VERSION } from '../src/modules/profiles/profile-options.js';

/**
 * FICTIONAL FIXTURES — NOT REAL PEOPLE. Seeds eight invented profiles (the same ones the app's demo
 * uses) for local development and staging mode (DEPLOY_ENV=staging). Refuses to run in production mode.
 *
 *   npm run db:seed                               # fixtures only
 *   npm run db:seed -- --for <userId>             # also give that user a profile, and have three
 *                                                 # fixtures like them, so a like back shows a match
 */
const config = loadConfig();
if (!config.fixturesAllowed) {
  createLogger({ level: 'error' }).error(
    'Refusing to seed fictional profiles: production mode (set DEPLOY_ENV=staging only before launch).',
  );
  process.exit(1);
}

/** Odd fixtures are women, even are men; "Show me" is spread so every test member sees someone. */
const AUDIENCE: Record<string, { gender: 'man' | 'woman'; showMe: 'men' | 'women' | 'everyone' }> = {
  '01': { gender: 'woman', showMe: 'men' },
  '02': { gender: 'man', showMe: 'women' },
  '03': { gender: 'woman', showMe: 'everyone' },
  '04': { gender: 'man', showMe: 'women' },
  '05': { gender: 'woman', showMe: 'men' },
  '06': { gender: 'man', showMe: 'everyone' },
  '07': { gender: 'woman', showMe: 'men' },
  '08': { gender: 'man', showMe: 'women' },
};

const FIXTURES = [
  [
    '01',
    'Amara',
    29,
    'South London',
    'Architect by day, amateur baker by night. Looking for someone who will judge my sourdough honestly.',
    ['long-term'],
    ['Cooking', 'Architecture', 'Live music', 'Cycling'],
    'A perfect Sunday looks like…',
    'Farmers market, long lunch, and a gig I have never heard of.',
    11,
  ],
  [
    '02',
    'Rory',
    33,
    'Manchester',
    'Secondary school science teacher. I will absolutely explain why the sky is blue if you ask.',
    ['long-term', 'figuring-it-out'],
    ['Hiking', 'Board games', 'Astronomy', 'Podcasts'],
    'I geek out about…',
    'Dark-sky parks. I have a list and I am working through it.',
    27,
  ],
  [
    '03',
    'Kemi',
    26,
    'Birmingham',
    'Product designer, plant parent, reformed night owl. Tell me your favourite album of the year.',
    ['new-friends', 'something-casual'],
    ['Film photography', 'Plants', 'Live music', 'Yoga'],
    'Green flags I look for…',
    'Asks follow-up questions. Remembers the answers.',
    42,
  ],
  [
    '04',
    'Fionn',
    31,
    'Glasgow',
    'Sound engineer. Fluent in sarcasm and terrible puns. Hoping to find a hiking partner who likes pubs at the end.',
    ['long-term'],
    ['Hiking', 'Live music', 'Cooking', 'Football'],
    'The way to win me over is…',
    'A homemade curry and a strong opinion about it.',
    58,
  ],
  [
    '05',
    'Zara',
    35,
    'Leeds',
    'Paediatric nurse, salsa beginner, aunt of three. Big on kindness, small on small talk.',
    ['long-term'],
    ['Dancing', 'Travel', 'Cooking', 'Volunteering'],
    'Together we could…',
    'Take a salsa class and be bad at it together.',
    73,
  ],
  [
    '06',
    'Callum',
    28,
    'Bristol',
    'Junior developer and weekend climber. Will trade bouldering tips for restaurant recommendations.',
    ['figuring-it-out', 'new-friends'],
    ['Climbing', 'Board games', 'Film photography', 'Coffee'],
    'A small thing that makes my day…',
    'When the barista gets the latte art right.',
    86,
  ],
  [
    '07',
    'Nia',
    30,
    'Cardiff',
    'Community radio host. Collector of vinyl, cookbooks and good stories.',
    ['long-term', 'new-friends'],
    ['Live music', 'Cooking', 'Reading', 'Podcasts'],
    'Ask me about…',
    'The time I accidentally interviewed my own childhood hero.',
    95,
  ],
  [
    '08',
    'Ewan',
    34,
    'Edinburgh',
    'Chef turned food writer. I take brunch seriously and myself less so.',
    ['something-casual', 'long-term'],
    ['Cooking', 'Travel', 'Hiking', 'Wine'],
    'My most controversial opinion…',
    'Pineapple belongs in a curry, not on a pizza.',
    104,
  ],
] as const;
const logger = createLogger({ level: 'info' });
const database = createDatabase(config.mongo, logger);
await database.connect();
const models = createModels(database.connection);
/** Fixture area labels mapped to the server's area list. */
const AREA_IDS: Record<string, string> = {
  'South London': 'south-london',
  Manchester: 'manchester',
  Birmingham: 'birmingham',
  Glasgow: 'glasgow',
  Leeds: 'leeds',
  Bristol: 'bristol',
  Cardiff: 'cardiff',
  Edinburgh: 'edinburgh',
};

/** A fixed birth date that gives the fixture its listed age on the seed day. */
function birthDateFor(age: number): Date {
  const now = new Date();
  return new Date(Date.UTC(now.getUTCFullYear() - age, 0, 1));
}

// Fixture documents seeded before onboarding stored a fixed `age`; it is now worked out from birthDate.
await database.connection.collection('profiles').updateMany({ isFixture: true }, { $unset: { age: '' } });

// Fixtures that fit the --for member (a woman who wants to see everyone) and like them first.
const LIKES_NEW_MEMBERS = new Set(['03', '04', '06']);

const forIndex = process.argv.indexOf('--for');
const forUser = forIndex > -1 ? process.argv[forIndex + 1] : undefined;

for (const [n, displayName, age, areaLabel, bio, goals, interests, question, answer, seed] of FIXTURES) {
  const id = `fixture-${n}`;
  await models.User.updateOne(
    { _id: id },
    { $setOnInsert: { _id: id, providerIssuer: 'fixture', providerSubject: id, status: 'active' } },
    { upsert: true },
  );
  await models.Profile.updateOne(
    { _id: id },
    {
      $set: {
        displayName,
        birthDate: birthDateFor(age),
        areaId: AREA_IDS[areaLabel] ?? 'central-london',
        areaLabel,
        bio,
        goals: [...goals],
        ...AUDIENCE[n],
        interests: [...interests],
        prompt: { question, answer },
        illustrationSeed: seed,
        isFixture: true,
        visible: true,
      },
    },
    { upsert: true },
  );
  if (forUser && LIKES_NEW_MEMBERS.has(n)) {
    await models.Decision.updateOne(
      { actorId: id, targetId: forUser },
      { $setOnInsert: { actorId: id, targetId: forUser, action: 'like' } },
      { upsert: true },
    );
  }
}

if (forUser) {
  if (!(await models.User.exists({ _id: forUser }))) {
    logger.warn({ forUser }, 'No such user: sign in once first (GET /users/me), then re-run with its id');
  } else {
    // Skips onboarding for this dev account: active, with a FICTIONAL profile and the current Terms.
    await models.User.updateOne({ _id: forUser, status: 'pending' }, { $set: { status: 'active' } });
    await models.Agreement.updateOne(
      { userId: forUser, document: 'terms', version: AGREEMENT_VERSION },
      { $setOnInsert: { acceptedAt: new Date() } },
      { upsert: true },
    );
    await models.Profile.updateOne(
      { _id: forUser },
      {
        $setOnInsert: {
          displayName: 'You (dev)',
          birthDate: birthDateFor(30),
          areaId: 'central-london',
          areaLabel: 'Central London',
          goals: ['long-term', 'new-friends'],
          gender: 'woman',
          showMe: 'everyone',
          interests: ['Live music', 'Cooking', 'Hiking', 'Film photography', 'Board games'],
          isFixture: true,
          visible: true,
        },
      },
      { upsert: true },
    );
  }
}

logger.info({ fixtures: FIXTURES.length, forUser: forUser ?? null }, 'FICTIONAL fixtures seeded');
await database.disconnect();
