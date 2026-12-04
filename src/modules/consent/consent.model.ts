import { randomUUID } from 'node:crypto';
import { Schema } from 'mongoose';

export const CONSENT_PURPOSES = ['self-identification'] as const;
export type ConsentPurpose = (typeof CONSENT_PURPOSES)[number];

/** Version of the self-identification explanation and consent wording shown in the app. */
export const SELF_ID_CONSENT_VERSION = '2026-12-04';

export const IDENTITY_OPTIONS = ['black', 'redhead'] as const;
export type IdentityOption = (typeof IDENTITY_OPTIONS)[number];

/**
 * Explicit consent records (UK GDPR Article 9(2)(a) for self-identification). A record is kept when
 * consent is withdrawn, as evidence of what was agreed and when; all are deleted with the account.
 */
export const consentSchema = new Schema(
  {
    _id: { type: String, default: () => randomUUID() },
    userId: { type: String, required: true },
    purpose: { type: String, required: true, enum: CONSENT_PURPOSES },
    version: { type: String, required: true, maxlength: 20 },
    grantedAt: { type: Date, required: true },
    withdrawnAt: { type: Date, default: null },
  },
  { strict: 'throw', versionKey: false },
);
consentSchema.index({ userId: 1, purpose: 1, withdrawnAt: 1 });

/**
 * SPECIAL CATEGORY DATA (racial or ethnic origin). Optional, held only under an active consent.
 * ISOLATION RULE: only the consent module and account deletion may touch this model. It is never
 * read by discovery, matching, Spark Coach, analytics, notifications or logs, never shown on a
 * profile and never used to rank, filter or match (tests/unit/self-identification-isolation.test.ts).
 * Withdrawal hard-deletes the document.
 */
export const selfIdentificationSchema = new Schema(
  {
    _id: { type: String, required: true },
    identities: { type: [String], enum: IDENTITY_OPTIONS, required: true },
    consentId: { type: String, required: true },
  },
  { timestamps: true, strict: 'throw', versionKey: false },
);
