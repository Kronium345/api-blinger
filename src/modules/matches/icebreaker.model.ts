import { Schema } from 'mongoose';

/**
 * One Break the Ice answer per member per match. Revealed to the other member only once both have
 * answered; deleted when the match ends. Never used for discovery, analytics, notifications, logs or AI.
 */
export const icebreakerResponseSchema = new Schema(
  {
    matchId: { type: String, required: true },
    memberId: { type: String, required: true },
    promptId: { type: String, required: true },
    answer: { type: String, required: true, maxlength: 300 },
  },
  { timestamps: true, strict: 'throw', versionKey: false },
);
icebreakerResponseSchema.index({ matchId: 1, memberId: 1 }, { unique: true });
icebreakerResponseSchema.index({ memberId: 1 });
