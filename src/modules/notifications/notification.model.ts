import { Schema } from 'mongoose';

export const PUSH_PLATFORMS = ['ios', 'android'] as const;
export type PushPlatform = (typeof PUSH_PLATFORMS)[number];

/**
 * Plan 15. One row per Expo push token; a token belongs to whoever registered it last. Tokens are
 * personal data: never logged, used only to deliver the four fixed notifications, deleted on opt-out,
 * sign-out, DeviceNotRegistered and account deletion.
 */
export const pushDeviceSchema = new Schema(
  {
    _id: { type: String, required: true }, // the Expo push token
    userId: { type: String, required: true },
    platform: { type: String, enum: PUSH_PLATFORMS, required: true },
  },
  { timestamps: true, strict: 'throw', versionKey: false },
);
pushDeviceSchema.index({ userId: 1 });

/** Per-type switches, stored on the server so they follow the member across phones. Missing = all on. */
export const notificationPrefsSchema = new Schema(
  {
    _id: { type: String, required: true }, // userId
    matches: { type: Boolean, required: true, default: true },
    messages: { type: Boolean, required: true, default: true },
    reminders: { type: Boolean, required: true, default: true },
  },
  { timestamps: true, strict: 'throw', versionKey: false },
);

/** At most one new-message push per recipient per match per window. `_id` = `${userId}:${matchId}`. */
export const pushThrottleSchema = new Schema(
  {
    _id: { type: String, required: true },
    userId: { type: String, required: true },
    until: { type: Date, required: true },
  },
  { strict: 'throw', versionKey: false },
);
pushThrottleSchema.index({ until: 1 }, { expireAfterSeconds: 0 });
pushThrottleSchema.index({ userId: 1 });
