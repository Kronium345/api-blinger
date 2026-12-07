import { randomUUID } from 'node:crypto';
import { Schema } from 'mongoose';

/** One like or pass per (actor, target). Undo deletes the actor's latest pass. */
export const decisionSchema = new Schema(
  {
    actorId: { type: String, required: true },
    targetId: { type: String, required: true },
    action: { type: String, enum: ['like', 'pass'], required: true },
  },
  { timestamps: true, strict: 'throw', versionKey: false },
);
decisionSchema.index({ actorId: 1, targetId: 1 }, { unique: true });
decisionSchema.index({ targetId: 1, action: 1 });
decisionSchema.index({ actorId: 1, createdAt: -1 });

/** A mutual like. `userA < userB` (canonical order) with a unique index, so a pair matches once. */
export const matchSchema = new Schema(
  {
    _id: { type: String, default: () => randomUUID() },
    userA: { type: String, required: true },
    userB: { type: String, required: true },
    endedAt: { type: Date },
    /** `expired`: no first message in time, or silence after the last one (plan 13); `closed`: Close kindly. */
    endedReason: {
      type: String,
      enum: ['blocked', 'unmatched', 'deleted', 'expired', 'closed', 'moderated'],
    },
    /** Close kindly: the other member sees a one-off notice until `until` (no name, photo or reply). */
    closedNotice: {
      type: new Schema(
        { to: { type: String, required: true }, until: { type: Date, required: true } },
        { _id: false, strict: 'throw' },
      ),
      required: false,
    },
    /** Break the Ice question id, set on first use (see matches/icebreaker-prompts.ts). */
    icebreakerPromptId: { type: String },
    /** When the match was made or last messaged: the Matches list is ordered by it. */
    lastActivityAt: { type: Date },
    /** Preview of the latest message, for the Matches list (the full text lives in `messages`). */
    lastMessage: {
      type: new Schema(
        {
          senderId: { type: String, required: true },
          body: { type: String, required: true },
          sentAt: { type: Date, required: true },
        },
        { _id: false, strict: 'throw' },
      ),
      required: false,
    },
    /** Per member: when they last opened the chat. Only used for their own unread marker, never shown to the other. */
    readAt: { type: Map, of: Date },
  },
  { timestamps: true, strict: 'throw', versionKey: false },
);
matchSchema.index({ userA: 1, userB: 1 }, { unique: true });
matchSchema.index({ userB: 1 });
matchSchema.index({ userA: 1, lastActivityAt: -1 });
matchSchema.index({ userB: 1, lastActivityAt: -1 });
// The expiry sweep (`npm run matches:expire`) and Close kindly notices.
matchSchema.index({ endedAt: 1, lastActivityAt: 1 });
matchSchema.index({ 'closedNotice.to': 1, 'closedNotice.until': 1 }, { sparse: true });

/**
 * A match that ended on its own while it was this member's turn (plan 13). No partner or match id:
 * only the kind and when, kept 30 days for the ghosting ladder and nothing else.
 */
export const matchLapseSchema = new Schema(
  {
    memberId: { type: String, required: true },
    kind: { type: String, enum: ['no-first-message', 'no-reply'], required: true },
    at: { type: Date, required: true },
  },
  { strict: 'throw', versionKey: false },
);
matchLapseSchema.index({ memberId: 1, at: -1 });
matchLapseSchema.index({ at: 1 }, { expireAfterSeconds: 30 * 24 * 60 * 60 });

/** Members who reached the review level of the ladder; a person decides any action (moderation queue). */
export const ghostingReviewSchema = new Schema(
  {
    _id: { type: String }, // member id
    flaggedAt: { type: Date, required: true },
    lapses: { type: Number, required: true },
    lastLapseAt: { type: Date, required: true },
  },
  { strict: 'throw', versionKey: false },
);

/**
 * Server-wide settings written once by the server itself. `match-expiry-start`: when match expiry
 * first ran on this database, so matches made before it get the full time (plan 13).
 */
export const appSettingSchema = new Schema(
  {
    _id: { type: String },
    at: { type: Date, required: true },
  },
  { strict: 'throw', versionKey: false },
);

export const canonicalPair = (a: string, b: string) =>
  a < b ? { userA: a, userB: b } : { userA: b, userB: a };
