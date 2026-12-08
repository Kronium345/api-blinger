import { randomUUID } from 'node:crypto';
import { Schema, type InferSchemaType } from 'mongoose';

export const USER_STATUSES = ['pending', 'active', 'suspended', 'deleting', 'deleted'] as const;
export type UserStatus = (typeof USER_STATUSES)[number];

/**
 * Users. `_id` is an opaque internal UUID. `billingId` is a separate random UUID used only as the
 * RevenueCat customer ID: it is never the user ID or email, and it is never accepted from the client.
 * Provider identity and email are restricted fields (not selected by default).
 */
export const userSchema = new Schema(
  {
    _id: { type: String, default: () => randomUUID() },
    providerIssuer: { type: String, required: true, select: false },
    providerSubject: { type: String, required: true, select: false },
    verifiedEmail: { type: String, select: false },
    /** Plan 19: when the one welcome email was sent (claimed before sending, released on failure). */
    welcomeEmailSentAt: { type: Date },
    /** Email accounts only: bcrypt hash. Never selected by default, logged or returned. */
    passwordHash: { type: String, select: false },
    billingId: { type: String, required: true, unique: true, default: () => randomUUID() },
    status: { type: String, enum: USER_STATUSES, required: true, default: 'pending' },
    roles: { type: [String], default: [] },
    adultEligibility: {
      status: { type: String, enum: ['unverified', 'verified', 'failed'], default: 'unverified' },
      method: { type: String },
      verifiedAt: { type: Date },
    },
    deletionRequestedAt: { type: Date },
    deletedAt: { type: Date },
  },
  { timestamps: true, strict: 'throw', versionKey: false },
);
userSchema.index({ providerIssuer: 1, providerSubject: 1 }, { unique: true });

export type UserDoc = InferSchemaType<typeof userSchema> & { _id: string };

/** Plan 17: when a member may next download their data (one export an hour). `_id` = userId. */
export const exportRequestSchema = new Schema(
  {
    _id: { type: String, required: true },
    until: { type: Date, required: true },
  },
  { strict: 'throw', versionKey: false },
);
exportRequestSchema.index({ until: 1 }, { expireAfterSeconds: 0 });
