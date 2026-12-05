import { randomUUID } from 'node:crypto';
import { Schema } from 'mongoose';

export const PHOTO_LIMIT = 6;
export const PHOTO_STATUSES = ['visible', 'pending', 'hidden'] as const;
export type PhotoStatus = (typeof PHOTO_STATUSES)[number];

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
    retainedForReport: { type: Boolean, required: true, default: false },
    /** The upload's Idempotency-Key, so a retried upload is stored once. */
    uploadKey: { type: String },
    /** Set when the owner deletes a photo that is report evidence: never shown again. */
    deletedAt: { type: Date },
  },
  { timestamps: true, strict: 'throw', versionKey: false },
);
photoSchema.index({ ownerId: 1, position: 1 });
photoSchema.index({ ownerId: 1, status: 1 });
photoSchema.index(
  { ownerId: 1, uploadKey: 1 },
  { unique: true, partialFilterExpression: { uploadKey: { $type: 'string' } } },
);
