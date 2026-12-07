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
    /**
     * Copied before the match (and its content) is deleted: the reported member's Break the Ice answer,
     * only if both had answered (it was revealed), and for a reported message, that message plus up to
     * 10 before it. All of it is text the reporter had already seen.
     */
    evidence: {
      type: new Schema(
        {
          icebreakerQuestion: { type: String },
          icebreakerAnswer: { type: String },
          /** The reported member's photos at the time (kept, hidden, for the retention period). */
          photoIds: { type: [String], default: undefined },
          messages: {
            type: [
              new Schema(
                {
                  from: { type: String, enum: ['reporter', 'reported'], required: true },
                  body: { type: String, required: true },
                  sentAt: { type: Date, required: true },
                },
                { _id: false, strict: 'throw' },
              ),
            ],
            default: undefined,
          },
        },
        { _id: false, strict: 'throw' },
      ),
      required: false,
    },
    status: { type: String, enum: ['open', 'actioned', 'dismissed'], required: true, default: 'open' },
    /** The moderation action that closed it (plan 14), and when. */
    actionId: { type: String },
    closedAt: { type: Date },
  },
  { timestamps: true, strict: 'throw', versionKey: false },
);
reportSchema.index({ status: 1, createdAt: 1 });
reportSchema.index({ targetId: 1 });
