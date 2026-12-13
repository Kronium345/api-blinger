import { enqueue } from '../../jobs/outbox.js';
import { WELCOME_EMAIL_JOB } from '../welcome/welcome.service.js';
import { trusted, type ClientSession } from 'mongoose';
import type { Models } from '../../database/models.js';
import type { Clock } from '../../lib/clock.js';
import { AppError, ErrorCode } from '../../lib/errors.js';
import type { CurrentUser } from '../users/users.service.js';
import { ageOn, formatIsoDate, fromStoredDate, parseIsoDate, toStoredDate } from './age.js';
import type { Gender, RelationshipGoal, ShowMe } from './profile.model.js';
import {
  AGREEMENT_VERSION,
  AREAS_BY_ID,
  CURATED_INTERESTS,
  PROFILE_LIMITS,
  PROMPTS_BY_ID,
} from './profile-options.js';
import {
  DISPLAY_NAME_PATTERN,
  interestKey,
  isAcceptableText,
  isValidCustomInterest,
  normaliseInterest,
} from './text-guards.js';

export interface ProfileLean {
  _id: string;
  displayName: string;
  /** Present only when explicitly selected (PROFILE_FIELDS does). Never sent to other members. */
  birthDate?: Date | null;
  /** Legacy fixture field from before onboarding existed. */
  age?: number | null;
  areaId?: string | null;
  areaLabel: string;
  bio?: string;
  goals?: string[];
  gender?: Gender | null;
  showMe?: ShowMe | null;
  interests?: string[];
  customInterests?: string[];
  prompt?: { questionId?: string | null; question?: string | null; answer?: string | null } | null;
  illustrationSeed?: number | null;
  isFixture: boolean;
}

/** What another member may see. Never DOB, coordinates, email or self-identification. */
export function toProfileView(p: ProfileLean, now: Date) {
  return {
    id: p._id,
    displayName: p.displayName,
    age: p.birthDate ? ageOn(fromStoredDate(p.birthDate), now) : (p.age ?? PROFILE_LIMITS.minimumAge),
    areaLabel: p.areaLabel,
    bio: p.bio ?? '',
    goals: (p.goals ?? []) as RelationshipGoal[],
    // Shown on profiles. `showMe` is private and never part of this view.
    gender: p.gender ?? null,
    interests: [...(p.interests ?? []), ...(p.customInterests ?? [])],
    ...(p.prompt?.question && p.prompt.answer
      ? { prompt: { question: p.prompt.question, answer: p.prompt.answer } }
      : {}),
    // Filled in by photos.decorate for the viewer (signed, short-lived URLs).
    photos: [] as { id: string; url: string; thumbUrl: string; alt: string }[],
    ...(typeof p.illustrationSeed === 'number' ? { illustration: { seed: p.illustrationSeed } } : {}),
    isFixture: p.isFixture,
  };
}

export type ProfileView = ReturnType<typeof toProfileView>;

/** Includes the private birth date so the age can be worked out; toProfileView never returns it. */
export const PROFILE_FIELDS =
  '_id displayName birthDate age areaId areaLabel bio goals gender showMe interests customInterests prompt illustrationSeed isFixture';

export interface ProfileInput {
  displayName: string;
  birthDate?: string | undefined;
  areaId: string;
  goals: RelationshipGoal[];
  gender: Gender;
  showMe: ShowMe;
  interests: string[];
  customInterests: string[];
  bio: string;
  prompt?: { questionId: string; answer: string } | null | undefined;
  acceptAgreementVersion?: string | undefined;
}

const underage = () => new AppError(403, ErrorCode.UNDERAGE, 'Blinger is for adults aged 18 and over.');
const invalid = (field: string, message: string) =>
  new AppError(400, ErrorCode.VALIDATION_ERROR, message, { details: { field } });
const invalidText = (field: string) =>
  new AppError(
    400,
    ErrorCode.INVALID_TEXT,
    'Please remove links, contact details or words that are not allowed on Blinger.',
    { details: { field } },
  );
const invalidInterest = (value: string, message: string) =>
  new AppError(400, ErrorCode.INVALID_INTEREST, message, { details: { value } });

/** Curated picks matched case-insensitively to the server list; custom tags checked and de-duplicated. */
export function normaliseInterests(curatedIn: string[], customIn: string[]) {
  const byKey = new Map([...CURATED_INTERESTS].map((i) => [interestKey(i), i]));
  const seen = new Set<string>();
  const curated: string[] = [];
  const custom: string[] = [];
  const add = (list: string[], value: string) => {
    if (!seen.has(interestKey(value))) list.push(value);
    seen.add(interestKey(value));
  };
  for (const raw of curatedIn) {
    const match = byKey.get(interestKey(raw));
    if (!match) throw invalidInterest(normaliseInterest(raw), 'That interest is not on the list.');
    add(curated, match);
  }
  const { minLength, maxLength } = PROFILE_LIMITS.customInterests;
  for (const raw of customIn) {
    const value = normaliseInterest(raw);
    const listed = byKey.get(interestKey(value));
    // A "custom" tag that is on the list is just that interest.
    if (listed) add(curated, listed);
    else if (isValidCustomInterest(value, minLength, maxLength)) add(custom, value);
    else
      throw invalidInterest(
        value,
        `Your own interests can be ${minLength}–${maxLength} letters, numbers, spaces, & or -, with no contact details.`,
      );
  }
  if (custom.length > PROFILE_LIMITS.customInterests.max)
    throw invalid('customInterests', `You can add up to ${PROFILE_LIMITS.customInterests.max} of your own.`);
  const total = curated.length + custom.length;
  const { min, max } = PROFILE_LIMITS.interests;
  if (total < min || total > max) throw invalid('interests', `Pick ${min} to ${max} interests.`);
  return { curated, custom };
}

export function createProfilesService(deps: {
  models: Models;
  clock: Clock;
  fixturesAllowed: boolean;
  /** Plan 22: hide members waiting on an age check (false when AGE_ASSURANCE_MODE=off). */
  ageHolds?: boolean;
}) {
  const { models, clock } = deps;

  async function latestAgreement(userId: string): Promise<string | null> {
    const row = await models.Agreement.findOne({ userId, document: 'terms' })
      .sort({ acceptedAt: -1 })
      .lean<{ version: string } | null>();
    return row?.version ?? null;
  }

  /** Validates a birth date and, if it is under 18, records that so the account can't finish onboarding. */
  async function checkBirthDate(user: CurrentUser, value: string, now: Date): Promise<Date> {
    const birth = parseIsoDate(value);
    const age = birth ? ageOn(birth, now) : -1;
    if (!birth || age > 120 || toStoredDate(birth) > now)
      throw invalid('birthDate', 'Enter a real date of birth.');
    if (age < PROFILE_LIMITS.minimumAge) {
      await models.User.updateOne(
        { _id: user.id },
        { $set: { 'adultEligibility.status': 'failed', 'adultEligibility.method': 'self-declared' } },
      );
      throw underage();
    }
    return toStoredDate(birth);
  }

  async function getMine(user: CurrentUser) {
    if (user.adultEligibility.status === 'failed') throw underage();
    const doc = await models.Profile.findById(user.id, PROFILE_FIELDS).lean<ProfileLean | null>();
    if (!doc) throw new AppError(404, ErrorCode.PROFILE_NOT_FOUND, 'You have not created a profile yet.');
    const birth = doc.birthDate ? fromStoredDate(doc.birthDate) : null;
    const view = toProfileView(doc, clock.now());
    return {
      id: doc._id,
      displayName: doc.displayName,
      birthDate: birth ? formatIsoDate(birth) : null,
      age: view.age,
      areaId: doc.areaId ?? null,
      areaLabel: doc.areaLabel,
      bio: doc.bio ?? '',
      goals: view.goals,
      gender: doc.gender ?? null,
      showMe: doc.showMe ?? null,
      interests: doc.interests ?? [],
      customInterests: doc.customInterests ?? [],
      prompt:
        doc.prompt?.question && doc.prompt.answer
          ? {
              questionId: doc.prompt.questionId ?? null,
              question: doc.prompt.question,
              answer: doc.prompt.answer,
            }
          : null,
      agreementVersion: await latestAgreement(user.id),
    };
  }

  return {
    /** What another member may see, aged as of now. */
    view(p: ProfileLean): ProfileView {
      return toProfileView(p, clock.now());
    },

    /** Filter for profiles that may be shown to others in this environment. */
    showableFilter(): Record<string, unknown> {
      // FICTIONAL fixtures only in development, tests and staging mode (DEPLOY_ENV=staging).
      const base: Record<string, unknown> = deps.fixturesAllowed
        ? { visible: true }
        : { visible: true, isFixture: false };
      // `$ne: true` also matches profiles that never had the field.
      return deps.ageHolds ? { ...base, ageHold: trusted({ $ne: true }) } : base;
    },

    /** GET /profiles/me: the member's own full profile, including their own birth date. */
    getMine,

    /**
     * POST /profiles/me/age-check: the onboarding birthday step. Nothing is stored for adults (the date is
     * saved with the profile); an under-18 date is recorded as failed eligibility, which is permanent.
     */
    async ageCheck(user: CurrentUser, birthDate: string): Promise<void> {
      if (user.adultEligibility.status === 'failed') throw underage();
      await checkBirthDate(user, birthDate, clock.now());
    },

    /**
     * PUT /profiles/me: creates the profile at the end of onboarding (and activates the account), or
     * replaces the editable fields. The birth date is set once and then locked.
     */
    async save(user: CurrentUser, input: ProfileInput) {
      if (user.adultEligibility.status === 'failed') throw underage();
      const now = clock.now();

      const displayName = input.displayName.trim().replace(/\s+/g, ' ');
      if (!DISPLAY_NAME_PATTERN.test(displayName))
        throw invalid('displayName', 'Use letters, spaces, apostrophes or hyphens in your name.');
      if (!isAcceptableText(displayName)) throw invalidText('displayName');
      const bio = input.bio.trim();
      if (bio && !isAcceptableText(bio)) throw invalidText('bio');

      const area = AREAS_BY_ID.get(input.areaId);
      if (!area) throw invalid('areaId', 'Choose an area from the list.');
      const goals = [...new Set(input.goals)];
      const { curated, custom } = normaliseInterests(input.interests, input.customInterests);

      let prompt: { questionId: string; question: string; answer: string } | null = null;
      if (input.prompt) {
        const question = PROMPTS_BY_ID.get(input.prompt.questionId);
        if (!question) throw invalid('prompt', 'Choose a prompt from the list.');
        const answer = input.prompt.answer.trim();
        if (!isAcceptableText(answer)) throw invalidText('prompt');
        prompt = { questionId: input.prompt.questionId, question, answer };
      }

      const existing = await models.Profile.findById(user.id, '+birthDate').lean<ProfileLean | null>();
      const storedBirth = existing?.birthDate ? formatIsoDate(fromStoredDate(existing.birthDate)) : null;

      let birthDate: Date | undefined;
      if (storedBirth) {
        if (input.birthDate && input.birthDate !== storedBirth)
          throw new AppError(
            400,
            ErrorCode.DOB_LOCKED,
            'Your date of birth can’t be changed in the app. Contact support if it’s wrong.',
          );
      } else {
        if (!input.birthDate) throw invalid('birthDate', 'Enter your date of birth.');
        // Recorded outside the transaction below (which then never runs): later attempts are refused too.
        birthDate = await checkBirthDate(user, input.birthDate, now);
      }

      const accepted = await latestAgreement(user.id);
      const accepting = input.acceptAgreementVersion === AGREEMENT_VERSION;
      if ((input.acceptAgreementVersion && !accepting) || (accepted !== AGREEMENT_VERSION && !accepting))
        throw new AppError(
          409,
          ErrorCode.AGREEMENT_REQUIRED,
          'Please accept the latest Terms and Community Guidelines.',
          { details: { version: AGREEMENT_VERSION } },
        );

      const session = await models.Profile.db.startSession();
      try {
        await session.withTransaction(async () => {
          await models.Profile.updateOne(
            { _id: user.id },
            {
              $set: {
                displayName,
                areaId: area.id,
                areaLabel: area.label,
                bio,
                goals,
                gender: input.gender,
                showMe: input.showMe,
                interests: curated,
                customInterests: custom,
                ...(prompt ? { prompt } : {}),
                ...(birthDate ? { birthDate } : {}),
              },
              ...(prompt ? {} : { $unset: { prompt: 1 } }),
              $setOnInsert: { isFixture: false, visible: true },
            },
            { upsert: true, session },
          );
          if (accepting && accepted !== AGREEMENT_VERSION) {
            await models.Agreement.updateOne(
              { userId: user.id, document: 'terms', version: AGREEMENT_VERSION },
              { $setOnInsert: { acceptedAt: now } },
              { upsert: true, session },
            );
          }
          if (user.status === 'pending') {
            const activated = await models.User.updateOne(
              { _id: user.id, status: 'pending' },
              { $set: { status: 'active', 'adultEligibility.method': 'self-declared' } },
              { session },
            );
            // Plan 19: the one welcome email, queued with the save so it can't be lost or sent twice.
            if (activated.modifiedCount === 1) {
              await enqueue(
                models,
                { key: `welcome:${user.id}`, type: WELCOME_EMAIL_JOB, payload: { userId: user.id } },
                now,
                session,
              );
            }
          }
        });
      } finally {
        await session.endSession();
      }
      return getMine(user);
    },

    async setVisible(userId: string, visible: boolean, session?: ClientSession) {
      await models.Profile.updateOne({ _id: userId }, { $set: { visible } }, session ? { session } : {});
    },
  };
}

export type ProfilesService = ReturnType<typeof createProfilesService>;
