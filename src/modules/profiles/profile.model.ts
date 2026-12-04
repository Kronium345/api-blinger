import { Schema } from 'mongoose';

export const RELATIONSHIP_GOALS = [
  'long-term',
  'something-casual',
  'new-friends',
  'figuring-it-out',
] as const;
export type RelationshipGoal = (typeof RELATIONSHIP_GOALS)[number];

/**
 * Discovery profile, keyed by the user ID. Holds only what other members may see: age (never DOB),
 * a coarse area label (never coordinates), goals, interests and one prompt. Self-identification is not
 * stored here. `visible` is false while the account is suspended or being deleted.
 * `isFixture` marks FICTIONAL seed profiles, which are never served in production.
 */
export const profileSchema = new Schema(
  {
    _id: { type: String, required: true },
    displayName: { type: String, required: true, maxlength: 40 },
    age: { type: Number, required: true, min: 18, max: 120 },
    areaLabel: { type: String, required: true, maxlength: 60 },
    bio: { type: String, default: '', maxlength: 500 },
    goals: { type: [String], enum: RELATIONSHIP_GOALS, default: [] },
    interests: { type: [String], default: [] },
    prompt: { question: { type: String, maxlength: 120 }, answer: { type: String, maxlength: 300 } },
    illustrationSeed: { type: Number },
    isFixture: { type: Boolean, required: true, default: false },
    visible: { type: Boolean, required: true, default: true },
  },
  { timestamps: true, strict: 'throw', versionKey: false },
);
profileSchema.index({ visible: 1, isFixture: 1, _id: 1 });
