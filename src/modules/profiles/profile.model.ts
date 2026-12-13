import { Schema } from 'mongoose';

export const RELATIONSHIP_GOALS = [
  'long-term',
  'something-casual',
  'new-friends',
  'figuring-it-out',
] as const;
export type RelationshipGoal = (typeof RELATIONSHIP_GOALS)[number];

/** Man or Woman only: owner's decision 2026-12-05 (risk recorded in docs/decisions.md). */
export const GENDERS = ['man', 'woman'] as const;
export type Gender = (typeof GENDERS)[number];
/** Who a member wants to see. Private: it can reveal sexual orientation (special category data). */
export const SHOW_ME = ['men', 'women', 'everyone'] as const;
export type ShowMe = (typeof SHOW_ME)[number];

/**
 * Discovery profile, keyed by the user ID. Other members see only the age (worked out from the
 * private `birthDate`, which is never sent to anyone but its owner), a coarse area from the server
 * list (never coordinates), goals, interests and one prompt. Self-identification is NEVER stored here
 * (see the self-identification module). `visible` is false while the account is being deleted.
 * `isFixture` marks FICTIONAL seed profiles, which are never served in production.
 */
export const profileSchema = new Schema(
  {
    _id: { type: String, required: true },
    displayName: { type: String, required: true, maxlength: 40 },
    birthDate: { type: Date, select: false },
    areaId: { type: String, maxlength: 40 },
    areaLabel: { type: String, required: true, maxlength: 60 },
    bio: { type: String, default: '', maxlength: 500 },
    goals: { type: [String], enum: RELATIONSHIP_GOALS, default: [] },
    // Optional in the schema so profiles from before plan 10 still load; required by PUT /profiles/me.
    gender: { type: String, enum: GENDERS },
    /** Private: only the owner sees it; used only for the discovery and likes filter. */
    showMe: { type: String, enum: SHOW_ME },
    interests: { type: [String], default: [] },
    customInterests: { type: [String], default: [] },
    prompt: {
      questionId: { type: String, maxlength: 40 },
      question: { type: String, maxlength: 120 },
      answer: { type: String, maxlength: 300 },
    },
    illustrationSeed: { type: Number },
    isFixture: { type: Boolean, required: true, default: false },
    visible: { type: Boolean, required: true, default: true },
    /** Plan 22: hidden from others until an age check is passed (separate from `visible`). */
    ageHold: { type: Boolean },
  },
  { timestamps: true, strict: 'throw', versionKey: false },
);
profileSchema.index({ visible: 1, isFixture: 1, _id: 1 });
profileSchema.index({ visible: 1, gender: 1, showMe: 1, _id: 1 });

/** Which version of the Terms and Community Guidelines a member accepted, and when (a contract, not consent). */
export const agreementSchema = new Schema(
  {
    userId: { type: String, required: true },
    document: { type: String, required: true, enum: ['terms'] },
    version: { type: String, required: true, maxlength: 20 },
    acceptedAt: { type: Date, required: true },
  },
  { strict: 'throw', versionKey: false },
);
agreementSchema.index({ userId: 1, document: 1, version: 1 }, { unique: true });
