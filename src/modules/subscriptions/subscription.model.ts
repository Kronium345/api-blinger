import { Schema, type InferSchemaType } from 'mongoose';

/**
 * Last verified RevenueCat snapshot per billing ID and environment. Writes are fenced on `fetchedAt`,
 * so a slower, older response can never overwrite a newer snapshot (out-of-order safe).
 * Retained after account deletion as a minimal pseudonymous billing record (keyed by billingId only).
 */
const itemSchema = new Schema(
  {
    entitlementKeys: { type: [String], default: [] },
    productId: { type: String, default: null },
    store: { type: String, required: true },
    status: { type: String, required: true },
    givesAccess: { type: Boolean, required: true },
    willRenew: { type: Boolean, default: null },
    currentPeriodEndsAt: { type: Date, default: null },
  },
  { _id: false },
);

export const subscriptionSchema = new Schema(
  {
    billingId: { type: String, required: true },
    environment: { type: String, enum: ['sandbox', 'production'], required: true },
    items: { type: [itemSchema], default: [] },
    fetchedAt: { type: Date, required: true },
    source: { type: String, enum: ['read', 'sync', 'webhook'], required: true },
  },
  { timestamps: true, versionKey: false },
);
subscriptionSchema.index({ billingId: 1, environment: 1 }, { unique: true });

export type SubscriptionDoc = InferSchemaType<typeof subscriptionSchema>;
