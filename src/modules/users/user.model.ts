import { randomUUID } from 'node:crypto';
import { Schema, type InferSchemaType } from 'mongoose';
import { AGE_REASONS, AGE_STATUSES } from '../age-assurance/age-assurance.rules.js';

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
    /**
     * Plan 22: age assurance. Only the outcome is kept: never the ID, the selfie, the date on the ID, the
     * store's age range or anything the provider saw. `ref` is the opaque id sent to the provider as
     * `vendor_data` (never the user id); `sessionId` is the provider's open session, kept until it's deleted.
     */
    ageAssurance: {
      status: { type: String, enum: AGE_STATUSES },
      reason: { type: String, enum: AGE_REASONS },
      method: { type: String, enum: ['document', 'moderator'] },
      decidedAt: { type: Date },
      decidedBy: { type: String, maxlength: 40 },
      ref: { type: String },
      sessionId: { type: String },
      checkedAt: { type: Date },
      sessionDay: { type: String },
      sessionsThatDay: { type: Number },
      sessionsTotal: { type: Number },
    },
    deletionRequestedAt: { type: Date },
    deletedAt: { type: Date },
  },
  { timestamps: true, strict: 'throw', versionKey: false },
);
userSchema.index({ providerIssuer: 1, providerSubject: 1 }, { unique: true });
userSchema.index({ 'ageAssurance.sessionId': 1 }, { sparse: true });
userSchema.index({ 'ageAssurance.status': 1 }, { sparse: true });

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
