import type { ClientSession } from 'mongoose';
import type { Models } from '../../database/models.js';
import { AppError, ErrorCode } from '../../lib/errors.js';
import type { RelationshipGoal } from './profile.model.js';

export interface ProfileLean {
  _id: string;
  displayName: string;
  age: number;
  areaLabel: string;
  bio?: string;
  goals?: string[];
  interests?: string[];
  prompt?: { question?: string | null; answer?: string | null } | null;
  illustrationSeed?: number | null;
  isFixture: boolean;
}

/** What another member may see. Never DOB, coordinates, email or self-identification. */
export function toProfileView(p: ProfileLean) {
  return {
    id: p._id,
    displayName: p.displayName,
    age: p.age,
    areaLabel: p.areaLabel,
    bio: p.bio ?? '',
    goals: (p.goals ?? []) as RelationshipGoal[],
    interests: p.interests ?? [],
    ...(p.prompt?.question && p.prompt.answer
      ? { prompt: { question: p.prompt.question, answer: p.prompt.answer } }
      : {}),
    photos: [] as { id: string; url: string; alt: string }[],
    ...(typeof p.illustrationSeed === 'number' ? { illustration: { seed: p.illustrationSeed } } : {}),
    isFixture: p.isFixture,
  };
}

export const PROFILE_FIELDS =
  '_id displayName age areaLabel bio goals interests prompt illustrationSeed isFixture';

export function createProfilesService(deps: { models: Models; isProduction: boolean }) {
  const { models } = deps;
  return {
    /** Filter for profiles that may be shown to others in this environment. */
    showableFilter(): Record<string, unknown> {
      return deps.isProduction ? { visible: true, isFixture: false } : { visible: true };
    },

    async getMine(userId: string) {
      const doc = await models.Profile.findById(userId, PROFILE_FIELDS).lean<ProfileLean>();
      if (!doc) throw new AppError(404, ErrorCode.PROFILE_NOT_FOUND, 'You have not created a profile yet.');
      return {
        id: doc._id,
        displayName: doc.displayName,
        goals: doc.goals ?? [],
        interests: doc.interests ?? [],
      };
    },

    async setVisible(userId: string, visible: boolean, session?: ClientSession) {
      await models.Profile.updateOne({ _id: userId }, { $set: { visible } }, session ? { session } : {});
    },
  };
}

export type ProfilesService = ReturnType<typeof createProfilesService>;
