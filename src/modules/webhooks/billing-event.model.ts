import { Schema, type InferSchemaType } from 'mongoose';

/**
 * Received RevenueCat webhook events: minimal metadata only (no prices, attributes or raw payload).
 * The unique index makes duplicate deliveries idempotent.
 */
export const billingEventSchema = new Schema(
  {
    provider: { type: String, enum: ['revenuecat'], required: true, default: 'revenuecat' },
    eventId: { type: String, required: true },
    environment: { type: String, required: true },
    type: { type: String, required: true },
    appId: { type: String },
    billingIds: { type: [String], default: [] },
    eventTimestamp: { type: Date },
    receivedAt: { type: Date, required: true },
    status: {
      type: String,
      enum: ['pending', 'processed', 'ignored', 'quarantined', 'failed'],
      required: true,
    },
    note: { type: String },
  },
  { versionKey: false },
);
billingEventSchema.index({ provider: 1, environment: 1, eventId: 1 }, { unique: true });

export type BillingEventDoc = InferSchemaType<typeof billingEventSchema>;
