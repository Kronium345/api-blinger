import { GENDERS, RELATIONSHIP_GOALS, SHOW_ME } from './profile.model.js';

/**
 * Server-owned choices for onboarding and profile editing. The app reads them from
 * GET /profiles/options and never hard-codes them.
 *
 * UK_AREAS: town and city centres (public geographic facts, rounded to ~1 km). The app works out the
 * nearest one ON THE DEVICE and sends only the area ID; coordinates are never sent to or stored by us.
 */
export interface Area {
  id: string;
  label: string;
  lat: number;
  lon: number;
}

export const UK_AREAS: readonly Area[] = [
  // London, split so "nearest" stays meaningful in a large city
  { id: 'central-london', label: 'Central London', lat: 51.513, lon: -0.124 },
  { id: 'north-london', label: 'North London', lat: 51.57, lon: -0.11 },
  { id: 'south-london', label: 'South London', lat: 51.45, lon: -0.11 },
  { id: 'east-london', label: 'East London', lat: 51.53, lon: -0.03 },
  { id: 'west-london', label: 'West London', lat: 51.5, lon: -0.25 },
  // England
  { id: 'bath', label: 'Bath', lat: 51.381, lon: -2.359 },
  { id: 'birmingham', label: 'Birmingham', lat: 52.486, lon: -1.89 },
  { id: 'blackpool', label: 'Blackpool', lat: 53.817, lon: -3.036 },
  { id: 'bolton', label: 'Bolton', lat: 53.578, lon: -2.429 },
  { id: 'bournemouth', label: 'Bournemouth', lat: 50.72, lon: -1.88 },
  { id: 'bradford', label: 'Bradford', lat: 53.796, lon: -1.759 },
  { id: 'brighton', label: 'Brighton', lat: 50.823, lon: -0.137 },
  { id: 'bristol', label: 'Bristol', lat: 51.454, lon: -2.588 },
  { id: 'cambridge', label: 'Cambridge', lat: 52.205, lon: 0.122 },
  { id: 'canterbury', label: 'Canterbury', lat: 51.28, lon: 1.079 },
  { id: 'carlisle', label: 'Carlisle', lat: 54.893, lon: -2.933 },
  { id: 'chelmsford', label: 'Chelmsford', lat: 51.736, lon: 0.48 },
  { id: 'cheltenham', label: 'Cheltenham', lat: 51.899, lon: -2.078 },
  { id: 'colchester', label: 'Colchester', lat: 51.896, lon: 0.892 },
  { id: 'coventry', label: 'Coventry', lat: 52.407, lon: -1.51 },
  { id: 'derby', label: 'Derby', lat: 52.922, lon: -1.476 },
  { id: 'exeter', label: 'Exeter', lat: 50.718, lon: -3.534 },
  { id: 'gloucester', label: 'Gloucester', lat: 51.864, lon: -2.244 },
  { id: 'guildford', label: 'Guildford', lat: 51.236, lon: -0.57 },
  { id: 'hull', label: 'Hull', lat: 53.745, lon: -0.336 },
  { id: 'ipswich', label: 'Ipswich', lat: 52.057, lon: 1.148 },
  { id: 'leeds', label: 'Leeds', lat: 53.8, lon: -1.549 },
  { id: 'leicester', label: 'Leicester', lat: 52.637, lon: -1.14 },
  { id: 'lincoln', label: 'Lincoln', lat: 53.231, lon: -0.538 },
  { id: 'liverpool', label: 'Liverpool', lat: 53.408, lon: -2.991 },
  { id: 'luton', label: 'Luton', lat: 51.879, lon: -0.417 },
  { id: 'maidstone', label: 'Maidstone', lat: 51.272, lon: 0.529 },
  { id: 'manchester', label: 'Manchester', lat: 53.481, lon: -2.242 },
  { id: 'middlesbrough', label: 'Middlesbrough', lat: 54.576, lon: -1.235 },
  { id: 'milton-keynes', label: 'Milton Keynes', lat: 52.041, lon: -0.759 },
  { id: 'newcastle', label: 'Newcastle upon Tyne', lat: 54.978, lon: -1.618 },
  { id: 'northampton', label: 'Northampton', lat: 52.24, lon: -0.903 },
  { id: 'norwich', label: 'Norwich', lat: 52.63, lon: 1.297 },
  { id: 'nottingham', label: 'Nottingham', lat: 52.954, lon: -1.158 },
  { id: 'oxford', label: 'Oxford', lat: 51.752, lon: -1.258 },
  { id: 'peterborough', label: 'Peterborough', lat: 52.574, lon: -0.241 },
  { id: 'plymouth', label: 'Plymouth', lat: 50.376, lon: -4.143 },
  { id: 'portsmouth', label: 'Portsmouth', lat: 50.805, lon: -1.087 },
  { id: 'preston', label: 'Preston', lat: 53.763, lon: -2.703 },
  { id: 'reading', label: 'Reading', lat: 51.454, lon: -0.978 },
  { id: 'sheffield', label: 'Sheffield', lat: 53.381, lon: -1.47 },
  { id: 'shrewsbury', label: 'Shrewsbury', lat: 52.708, lon: -2.754 },
  { id: 'southampton', label: 'Southampton', lat: 50.91, lon: -1.404 },
  { id: 'stoke-on-trent', label: 'Stoke-on-Trent', lat: 53.003, lon: -2.18 },
  { id: 'sunderland', label: 'Sunderland', lat: 54.906, lon: -1.381 },
  { id: 'swindon', label: 'Swindon', lat: 51.558, lon: -1.782 },
  { id: 'truro', label: 'Truro', lat: 50.263, lon: -5.051 },
  { id: 'wolverhampton', label: 'Wolverhampton', lat: 52.587, lon: -2.129 },
  { id: 'worcester', label: 'Worcester', lat: 52.193, lon: -2.221 },
  { id: 'york', label: 'York', lat: 53.96, lon: -1.082 },
  // Scotland
  { id: 'aberdeen', label: 'Aberdeen', lat: 57.15, lon: -2.094 },
  { id: 'dundee', label: 'Dundee', lat: 56.462, lon: -2.971 },
  { id: 'edinburgh', label: 'Edinburgh', lat: 55.953, lon: -3.188 },
  { id: 'glasgow', label: 'Glasgow', lat: 55.864, lon: -4.252 },
  { id: 'inverness', label: 'Inverness', lat: 57.478, lon: -4.224 },
  { id: 'perth', label: 'Perth', lat: 56.396, lon: -3.437 },
  { id: 'stirling', label: 'Stirling', lat: 56.117, lon: -3.937 },
  // Wales
  { id: 'aberystwyth', label: 'Aberystwyth', lat: 52.415, lon: -4.083 },
  { id: 'bangor', label: 'Bangor', lat: 53.227, lon: -4.129 },
  { id: 'cardiff', label: 'Cardiff', lat: 51.481, lon: -3.179 },
  { id: 'newport', label: 'Newport', lat: 51.588, lon: -2.998 },
  { id: 'swansea', label: 'Swansea', lat: 51.621, lon: -3.944 },
  { id: 'wrexham', label: 'Wrexham', lat: 53.046, lon: -2.993 },
  // Northern Ireland
  { id: 'belfast', label: 'Belfast', lat: 54.597, lon: -5.93 },
  { id: 'derry', label: 'Derry~Londonderry', lat: 54.997, lon: -7.309 },
  { id: 'newry', label: 'Newry', lat: 54.176, lon: -6.349 },
];

export const AREAS_BY_ID: ReadonlyMap<string, Area> = new Map(UK_AREAS.map((a) => [a.id, a]));

export const INTEREST_GROUPS: readonly { id: string; label: string; interests: readonly string[] }[] = [
  {
    id: 'food',
    label: 'Food and drink',
    interests: ['Cooking', 'Baking', 'Coffee', 'Wine', 'Craft beer', 'Street food', 'Vegan food', 'Brunch'],
  },
  {
    id: 'arts',
    label: 'Music and arts',
    interests: [
      'Live music',
      'Dancing',
      'Singing',
      'Vinyl',
      'Film photography',
      'Art galleries',
      'Theatre',
      'Poetry',
      'Architecture',
      'Fashion',
    ],
  },
  {
    id: 'active',
    label: 'Outdoors and active',
    interests: [
      'Hiking',
      'Running',
      'Cycling',
      'Climbing',
      'Swimming',
      'Yoga',
      'Gym',
      'Football',
      'Basketball',
      'Martial arts',
      'Camping',
    ],
  },
  {
    id: 'mind',
    label: 'Ideas and culture',
    interests: [
      'Reading',
      'Writing',
      'Podcasts',
      'History',
      'Languages',
      'Science',
      'Astronomy',
      'Film',
      'Documentaries',
      'Museums',
    ],
  },
  {
    id: 'home',
    label: 'Home and play',
    interests: ['Board games', 'Video games', 'Puzzles', 'Crafts', 'Gardening', 'Plants', 'Dogs', 'Cats'],
  },
  {
    id: 'out',
    label: 'Going out and away',
    interests: ['Travel', 'Road trips', 'Festivals', 'Comedy', 'Karaoke', 'Nightlife'],
  },
  {
    id: 'community',
    label: 'Community and care',
    interests: ['Volunteering', 'Mentoring', 'Activism', 'Faith', 'Natural hair', 'Skincare'],
  },
];

export const CURATED_INTERESTS: ReadonlySet<string> = new Set(INTEREST_GROUPS.flatMap((g) => g.interests));

export const PROMPT_QUESTIONS: readonly { id: string; question: string }[] = [
  { id: 'perfect-sunday', question: 'A perfect Sunday looks like…' },
  { id: 'geek-out', question: 'I geek out about…' },
  { id: 'green-flags', question: 'Green flags I look for…' },
  { id: 'ask-me', question: 'Ask me about…' },
  { id: 'controversial', question: 'My most controversial opinion…' },
  { id: 'win-me-over', question: 'The way to win me over is…' },
  { id: 'together', question: 'Together we could…' },
  { id: 'small-thing', question: 'A small thing that makes my day…' },
  { id: 'family-taught', question: 'Something my family taught me…' },
  { id: 'first-date', question: 'My ideal first date…' },
];

export const PROMPTS_BY_ID: ReadonlyMap<string, string> = new Map(
  PROMPT_QUESTIONS.map((p) => [p.id, p.question]),
);

/** Version of the Terms and Community Guidelines a member accepts at onboarding. */
export const AGREEMENT_VERSION = '2026-12-04';

export const PROFILE_LIMITS = {
  minimumAge: 18,
  displayName: { min: 2, max: 40 },
  bio: { max: 500 },
  promptAnswer: { max: 300 },
  goals: { min: 1, max: RELATIONSHIP_GOALS.length },
  interests: { min: 3, max: 10 },
  customInterests: { max: 3, minLength: 2, maxLength: 30 },
} as const;

export function profileOptions() {
  return {
    areas: UK_AREAS,
    interestGroups: INTEREST_GROUPS,
    goals: RELATIONSHIP_GOALS,
    genders: GENDERS.map((id) => ({ id, label: id === 'man' ? 'Man' : 'Woman' })),
    showMe: SHOW_ME.map((id) => ({
      id,
      label: id === 'men' ? 'Men' : id === 'women' ? 'Women' : 'Everyone',
    })),
    promptQuestions: PROMPT_QUESTIONS,
    agreementVersion: AGREEMENT_VERSION,
    limits: PROFILE_LIMITS,
  };
}
