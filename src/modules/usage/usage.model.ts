import { Schema, type InferSchemaType } from 'mongoose';

export const USAGE_FEATURES = ['likes', 'undo', 'ai'] as const;
export type UsageFeature = (typeof USAGE_FEATURES)[number];

/** One counter per user, feature and UTC window (e.g. `day:2026-12-04`, `month:2026-12`). */
export const usageCounterSchema = new Schema(
  {
    userId: { type: String, required: true },
    feature: { type: String, enum: USAGE_FEATURES, required: true },
    period: { type: String, required: true },
    used: { type: Number, required: true, default: 0, min: 0 },
    reserved: { type: Number, required: true, default: 0, min: 0 },
    resetAt: { type: Date, required: true },
  },
  { timestamps: true, versionKey: false },
);
usageCounterSchema.index({ userId: 1, feature: 1, period: 1 }, { unique: true });

/**
 * A quota-consuming operation, keyed by the client's Idempotency-Key. Reserved before the work,
 * committed on success, released on failure or lease expiry. Stores no prompts; the AI result is kept
 * briefly only so a retried request replays the same answer without charging twice.
 */
export const usageOperationSchema = new Schema(
  {
    userId: { type: String, required: true },
    feature: { type: String, enum: USAGE_FEATURES, required: true },
    idempotencyKey: { type: String, required: true },
    requestHash: { type: String, required: true },
    status: { type: String, enum: ['reserved', 'committed', 'released'], required: true },
    periods: { type: [String], default: [] },
    leaseUntil: { type: Date, required: true },
    result: { type: Schema.Types.Mixed },
    tokenUsage: { inputTokens: Number, outputTokens: Number, model: String },
    expiresAt: { type: Date, required: true },
  },
  { timestamps: true, versionKey: false },
);
usageOperationSchema.index({ userId: 1, feature: 1, idempotencyKey: 1 }, { unique: true });
usageOperationSchema.index({ status: 1, leaseUntil: 1 });
// Ephemeral: removed asynchronously after expiry (replay window), acceptable for this data.
usageOperationSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });

export type UsageCounterDoc = InferSchemaType<typeof usageCounterSchema>;
export type UsageOperationDoc = InferSchemaType<typeof usageOperationSchema> & { _id: unknown };
