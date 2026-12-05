import { Schema } from 'mongoose';

/**
 * A pending email sign-in code: one per address (a new request replaces it). Only HMACs are stored,
 * never the address or the code. Expired rows are removed by the TTL index.
 */
export const emailCodeSchema = new Schema(
  {
    emailHash: { type: String, required: true },
    codeHash: { type: String, required: true },
    attempts: { type: Number, required: true, default: 0 },
    expiresAt: { type: Date, required: true },
  },
  { timestamps: true, strict: 'throw', versionKey: false },
);
emailCodeSchema.index({ emailHash: 1 }, { unique: true });
emailCodeSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });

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
