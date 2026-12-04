import { Schema } from 'mongoose';

export const MESSAGE_MAX = 1000;

/**
 * A chat message between two matched members. Text only. Deleted with the match's other content
 * when the match ends (unmatch, block, report, account deletion). `_id` is an ObjectId, so messages
 * written in the same millisecond still sort in the order they were written.
 */
export const messageSchema = new Schema(
  {
    matchId: { type: String, required: true },
    senderId: { type: String, required: true },
    body: { type: String, required: true, maxlength: MESSAGE_MAX },
    /** Chosen by the app per message, so a retried send is stored once. */
    clientId: { type: String, required: true },
    /** From the service clock (not Mongoose timestamps), so it lines up with the match's activity time. */
    createdAt: { type: Date, required: true },
  },
  { strict: 'throw', versionKey: false },
);
messageSchema.index({ matchId: 1, createdAt: -1, _id: -1 });
messageSchema.index({ matchId: 1, senderId: 1, clientId: 1 }, { unique: true });
messageSchema.index({ senderId: 1 });
