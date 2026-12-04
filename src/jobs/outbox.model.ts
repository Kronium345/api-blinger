import { Schema, type InferSchemaType } from 'mongoose';

/**
 * Durable job outbox. Jobs are written in the same transaction as the change that needs them, so they
 * survive restarts. A worker leases one job at a time; failures retry with backoff, then dead-letter.
 */
export const OUTBOX_STATUSES = ['pending', 'processing', 'done', 'dead'] as const;

export const outboxSchema = new Schema(
  {
    key: { type: String, required: true, unique: true },
    type: { type: String, required: true },
    payload: { type: Schema.Types.Mixed, default: {} },
    status: { type: String, enum: OUTBOX_STATUSES, required: true, default: 'pending' },
    attempts: { type: Number, required: true, default: 0 },
    availableAt: { type: Date, required: true },
    leaseUntil: { type: Date },
    lastError: { type: String },
  },
  { timestamps: true, versionKey: false, minimize: false },
);
outboxSchema.index({ status: 1, availableAt: 1 });

export type OutboxDoc = InferSchemaType<typeof outboxSchema> & { _id: unknown };
