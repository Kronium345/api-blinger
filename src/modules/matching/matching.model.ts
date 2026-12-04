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
    endedReason: { type: String, enum: ['blocked', 'unmatched', 'deleted'] },
    /** Break the Ice question id, set on first use (see matches/icebreaker-prompts.ts). */
    icebreakerPromptId: { type: String },
  },
  { timestamps: true, strict: 'throw', versionKey: false },
);
matchSchema.index({ userA: 1, userB: 1 }, { unique: true });
matchSchema.index({ userB: 1 });

export const canonicalPair = (a: string, b: string) =>
  a < b ? { userA: a, userB: b } : { userA: b, userB: a };
