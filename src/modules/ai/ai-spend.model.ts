import { Schema } from 'mongoose';

/**
 * Plan 16. Spark Coach's OpenAI spend per calendar month (UTC), `_id` = `YYYY-MM`. Money and counts
 * only: no member ids, features or text. `pauseLoggedAt` makes the "budget reached" warning log once.
 */
export const aiSpendSchema = new Schema(
  {
    _id: { type: String, required: true },
    /** Millionths of a US dollar. */
    costMicros: { type: Number, required: true, default: 0 },
    requests: { type: Number, required: true, default: 0 },
    pauseLoggedAt: { type: Date, required: false },
  },
  { timestamps: true, strict: 'throw', versionKey: false },
);
