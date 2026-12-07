import { randomUUID } from 'node:crypto';
import { Schema } from 'mongoose';

/**
 * Moderation and appeals (plan 14). These are safety records: they outlive account deletion until
 * `expiresAt` (SAFETY_RETENTION_DAYS after they're made) and hold ids and categories only, never
 * copies of profile text. Only the CLI (`npm run mod`) writes actions; members see a reduced view.
 */

/** What a member is told an action was about. Report reasons map one to one, plus `ghosting`. */
export const POLICY_CATEGORIES = [
  'fake-profile',
  'harassment',
  'inappropriate-content',
  'underage',
  'scam',
  'ghosting',
  'other',
] as const;
export type PolicyCategory = (typeof POLICY_CATEGORIES)[number];

export const ACTION_KINDS = ['warn', 'remove', 'suspend', 'ban', 'dismiss', 'restore'] as const;
export type ActionKind = (typeof ACTION_KINDS)[number];

/** The part of a profile a `remove` action took down. */
export const REMOVABLE_PARTS = ['photo', 'bio', 'prompt', 'custom-tags'] as const;
export type RemovablePart = (typeof REMOVABLE_PARTS)[number];

export const moderationActionSchema = new Schema(
  {
    _id: { type: String, default: () => randomUUID() },
    memberId: { type: String, required: true },
    kind: { type: String, enum: ACTION_KINDS, required: true },
    category: { type: String, enum: POLICY_CATEGORIES },
    part: { type: String, enum: REMOVABLE_PARTS },
    photoId: { type: String },
    /** Reports this action closed. */
    reportIds: { type: [String], default: [] },
    /** It also resolved the member's ghosting review flag. */
    ghostingFlag: { type: Boolean },
    /** Timed suspension: when it lifts. Absent on an indefinite suspension. */
    endsAt: { type: Date },
    /** Ban: when the account is deleted unless an appeal succeeds (or now, with `--now`). */
    banFinalizeAt: { type: Date },
    /** Ban: when the account was deleted and the identity hashes stored. */
    finalizedAt: { type: Date },
    /** A suspension or ban stopped applying (lifted at its end, restored, or overturned on appeal). */
    endedAt: { type: Date },
    /** A moderator label from `--as` (not a member id). Never shown to the member. */
    moderator: { type: String, required: true, maxlength: 40 },
    /** Internal note. Never shown to the member and never logged. */
    note: { type: String, maxlength: 1000 },
    /** Warnings and removals: when the member dismissed the notice in the app. */
    seenAt: { type: Date },
    expiresAt: { type: Date, required: true },
  },
  { timestamps: true, strict: 'throw', versionKey: false },
);
moderationActionSchema.index({ memberId: 1, createdAt: -1 });
moderationActionSchema.index({ kind: 1, endedAt: 1, endsAt: 1 });
moderationActionSchema.index({ kind: 1, finalizedAt: 1, banFinalizeAt: 1 });
moderationActionSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });

export const APPEAL_STATUSES = ['open', 'upheld', 'overturned'] as const;
export type AppealStatus = (typeof APPEAL_STATUSES)[number];

/** One appeal per action, ever (a second is `409 APPEAL_EXISTS`). A person decides it. */
export const appealSchema = new Schema(
  {
    _id: { type: String, default: () => randomUUID() },
    actionId: { type: String, required: true },
    memberId: { type: String, required: true },
    text: { type: String, required: true, maxlength: 1000 },
    via: { type: String, enum: ['app', 'email'], required: true },
    status: { type: String, enum: APPEAL_STATUSES, required: true, default: 'open' },
    /** The moderator's short reply, shown to the member with the outcome. */
    reply: { type: String, maxlength: 500 },
    decidedAt: { type: Date },
    decidedBy: { type: String, maxlength: 40 },
    /** When the member dismissed the outcome in the app. */
    seenAt: { type: Date },
    expiresAt: { type: Date, required: true },
  },
  { timestamps: true, strict: 'throw', versionKey: false },
);
appealSchema.index({ actionId: 1 }, { unique: true });
appealSchema.index({ status: 1, createdAt: 1 });
appealSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });

/**
 * A banned sign-in identity: HMAC-SHA256 (MODERATION_HASH_SECRET) of `apple:<sub>`, `google:<sub>` or
 * `email:<normalised address>`. Nothing readable is kept. Sign-in and sign-up with one are refused.
 */
export const bannedIdentitySchema = new Schema(
  {
    _id: { type: String },
    /** The ban action, so an overturned appeal can remove its hashes. */
    actionId: { type: String, required: true },
    bannedAt: { type: Date, required: true },
    expiresAt: { type: Date, required: true },
  },
  { strict: 'throw', versionKey: false },
);
bannedIdentitySchema.index({ actionId: 1 });
bannedIdentitySchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });
