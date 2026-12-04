import { randomUUID } from 'node:crypto';
import { Schema } from 'mongoose';

/** A block hides both members from each other everywhere (discovery, likes, matches). */
export const blockSchema = new Schema(
  {
    blockerId: { type: String, required: true },
    blockedId: { type: String, required: true },
  },
  { timestamps: true, strict: 'throw', versionKey: false },
);
blockSchema.index({ blockerId: 1, blockedId: 1 }, { unique: true });
blockSchema.index({ blockedId: 1 });

export const REPORT_REASONS = [
  'fake-profile',
  'harassment',
  'inappropriate-content',
  'underage',
  'scam',
  'other',
] as const;

/** Held for moderation. Kept for the safety retention period even after either account is deleted. */
export const reportSchema = new Schema(
  {
    _id: { type: String, default: () => randomUUID() },
    reporterId: { type: String, required: true },
    targetId: { type: String, required: true },
    reason: { type: String, enum: REPORT_REASONS, required: true },
    details: { type: String, maxlength: 1000 },
    status: { type: String, enum: ['open', 'actioned', 'dismissed'], required: true, default: 'open' },
  },
  { timestamps: true, strict: 'throw', versionKey: false },
);
reportSchema.index({ status: 1, createdAt: 1 });
reportSchema.index({ targetId: 1 });
