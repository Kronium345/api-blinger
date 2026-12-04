import { randomUUID } from 'node:crypto';
import { Schema } from 'mongoose';

/**
 * One row per refresh token issued. Tokens are stored only as an HMAC. Every refresh rotates: the old
 * row is marked `rotatedAt` and a new row joins the same `familyId`. Presenting a rotated token again
 * means it was copied, so the whole family is revoked. Rows expire via TTL after `expiresAt`.
 */
export const refreshSessionSchema = new Schema(
  {
    _id: { type: String, default: () => randomUUID() },
    userId: { type: String, required: true },
    familyId: { type: String, required: true },
    tokenHash: { type: String, required: true },
    /** The real sign-in this family started from; access tokens carry it as `auth_time`. */
    authTime: { type: Date, required: true },
    expiresAt: { type: Date, required: true },
    rotatedAt: { type: Date },
    revokedAt: { type: Date },
  },
  { timestamps: true, strict: 'throw', versionKey: false },
);
refreshSessionSchema.index({ tokenHash: 1 }, { unique: true });
refreshSessionSchema.index({ familyId: 1 });
refreshSessionSchema.index({ userId: 1 });
refreshSessionSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });
