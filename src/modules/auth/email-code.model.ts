import { Schema } from 'mongoose';

/**
 * A pending 6-digit code, for confirming a sign-up or resetting a password: one per address (a new
 * request replaces it). Only HMACs are stored, never the address or the code; a sign-up also holds the
 * chosen password's bcrypt hash until it is confirmed. Expired rows are removed by the TTL index.
 */
export const emailCodeSchema = new Schema(
  {
    emailHash: { type: String, required: true },
    purpose: { type: String, enum: ['signup', 'reset'], required: true, default: 'signup' },
    codeHash: { type: String, required: true },
    pendingPasswordHash: { type: String, select: false },
    attempts: { type: Number, required: true, default: 0 },
    expiresAt: { type: Date, required: true },
  },
  { timestamps: true, strict: 'throw', versionKey: false },
);
emailCodeSchema.index({ emailHash: 1 }, { unique: true });
emailCodeSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });

/** One row per wrong password, for the per-address limit (10 in 15 minutes); kept 15 minutes. */
export const emailFailureSchema = new Schema(
  {
    emailHash: { type: String, required: true },
    at: { type: Date, required: true },
  },
  { strict: 'throw', versionKey: false },
);
emailFailureSchema.index({ emailHash: 1, at: -1 });
emailFailureSchema.index({ at: 1 }, { expireAfterSeconds: 15 * 60 });

/** One row per code sent, for the per-address send limits; kept an hour. */
export const emailSendSchema = new Schema(
  {
    emailHash: { type: String, required: true },
    sentAt: { type: Date, required: true },
  },
  { strict: 'throw', versionKey: false },
);
emailSendSchema.index({ emailHash: 1, sentAt: -1 });
emailSendSchema.index({ sentAt: 1 }, { expireAfterSeconds: 60 * 60 });
