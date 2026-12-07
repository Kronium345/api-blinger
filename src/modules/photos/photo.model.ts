import { randomUUID } from 'node:crypto';
import { Schema } from 'mongoose';

export const PHOTO_LIMIT = 6;
export const PHOTO_STATUSES = ['visible', 'pending', 'hidden'] as const;
export type PhotoStatus = (typeof PHOTO_STATUSES)[number];
/** Main photo face check result (plan 12). Owner-only; never used for anything but the slot-1 rule. */
export const FACE_CHECKS = ['solo', 'none', 'multiple', 'unchecked'] as const;
export type FaceCheckResult = (typeof FACE_CHECKS)[number];

/**
 * A member's profile photo. The image bytes live in GridFS (bucket `photos`): a re-encoded full size
 * (max 1600 px, no metadata) and a 400 px thumbnail. `status` decides who sees it: `visible` everyone
 * allowed to see the profile, `pending` only the owner (for when moderation exists), `hidden` nobody
 * (taken down, or kept only as report evidence). `retainedForReport` keeps the files after deletion.
 */
export const photoSchema = new Schema(
  {
    _id: { type: String, default: () => randomUUID() },
    ownerId: { type: String, required: true },
    position: { type: Number, required: true, min: 0 },
    fullFileId: { type: Schema.Types.ObjectId, required: true },
    thumbFileId: { type: Schema.Types.ObjectId, required: true },
    width: { type: Number, required: true },
    height: { type: Number, required: true },
    bytes: { type: Number, required: true },
    status: { type: String, enum: PHOTO_STATUSES, required: true },
    /** Faces counted at upload (YuNet): photo 1 must be `solo`. Only the verdict is kept. */
    faceCheck: { type: String, enum: FACE_CHECKS, required: true, default: 'unchecked' },
    retainedForReport: { type: Boolean, required: true, default: false },
    /** The upload's Idempotency-Key, so a retried upload is stored once. */
    uploadKey: { type: String },
    /** Plan 14: when a moderator looked at it (the review queue lists photos without one). */
    reviewedAt: { type: Date },
    /** Set when the owner deletes a photo that is report evidence: never shown again. */
    deletedAt: { type: Date },
  },
  { timestamps: true, strict: 'throw', versionKey: false },
);
photoSchema.index({ ownerId: 1, position: 1 });
photoSchema.index({ ownerId: 1, status: 1 });
photoSchema.index({ reviewedAt: 1, createdAt: 1 });
photoSchema.index(
  { ownerId: 1, uploadKey: 1 },
  { unique: true, partialFilterExpression: { uploadKey: { $type: 'string' } } },
);
