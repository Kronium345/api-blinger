import { trusted, type Connection } from 'mongoose';
import { consentSchema, selfIdentificationSchema } from '../modules/consent/consent.model.js';
import { outboxSchema } from '../jobs/outbox.model.js';
import { refreshSessionSchema } from '../modules/auth/refresh-session.model.js';
import { icebreakerResponseSchema } from '../modules/matches/icebreaker.model.js';
import { messageSchema } from '../modules/matches/message.model.js';
import {
  appealSchema,
  bannedIdentitySchema,
  moderationActionSchema,
} from '../modules/moderation/moderation.model.js';
import {
  notificationPrefsSchema,
  pushDeviceSchema,
  pushThrottleSchema,
} from '../modules/notifications/notification.model.js';
import { photoSchema } from '../modules/photos/photo.model.js';
import { emailCodeSchema, emailSendSchema, emailFailureSchema } from '../modules/auth/email-code.model.js';
import {
  appSettingSchema,
  decisionSchema,
  ghostingReviewSchema,
  matchLapseSchema,
  matchSchema,
} from '../modules/matching/matching.model.js';
import { agreementSchema, profileSchema } from '../modules/profiles/profile.model.js';
import { blockSchema, reportSchema } from '../modules/safety/safety.model.js';
import { subscriptionSchema } from '../modules/subscriptions/subscription.model.js';
import { usageCounterSchema, usageOperationSchema } from '../modules/usage/usage.model.js';
import { exportRequestSchema, userSchema } from '../modules/users/user.model.js';
import { aiSpendSchema } from '../modules/ai/ai-spend.model.js';
import { ageCheckSpendSchema } from '../modules/age-assurance/age-check-spend.model.js';
import { billingEventSchema } from '../modules/webhooks/billing-event.model.js';

function register(connection: Connection) {
  return {
    User: connection.model('User', userSchema, 'users'),
    Subscription: connection.model('Subscription', subscriptionSchema, 'subscriptions'),
    BillingEvent: connection.model('BillingEvent', billingEventSchema, 'billing_events'),
    Outbox: connection.model('Outbox', outboxSchema, 'outbox'),
    UsageCounter: connection.model('UsageCounter', usageCounterSchema, 'usage_counters'),
    UsageOperation: connection.model('UsageOperation', usageOperationSchema, 'usage_operations'),
    RefreshSession: connection.model('RefreshSession', refreshSessionSchema, 'refresh_sessions'),
    Profile: connection.model('Profile', profileSchema, 'profiles'),
    Agreement: connection.model('Agreement', agreementSchema, 'agreements'),
    Consent: connection.model('Consent', consentSchema, 'consents'),
    // Special category data: see the isolation rule in consent.model.ts.
    SelfIdentification: connection.model(
      'SelfIdentification',
      selfIdentificationSchema,
      'self_identifications',
    ),
    Decision: connection.model('Decision', decisionSchema, 'decisions'),
    Match: connection.model('Match', matchSchema, 'matches'),
    IcebreakerResponse: connection.model(
      'IcebreakerResponse',
      icebreakerResponseSchema,
      'icebreaker_responses',
    ),
    Message: connection.model('Message', messageSchema, 'messages'),
    MatchLapse: connection.model('MatchLapse', matchLapseSchema, 'match_lapses'),
    GhostingReview: connection.model('GhostingReview', ghostingReviewSchema, 'ghosting_reviews'),
    AppSetting: connection.model('AppSetting', appSettingSchema, 'app_settings'),
    EmailCode: connection.model('EmailCode', emailCodeSchema, 'email_codes'),
    EmailSend: connection.model('EmailSend', emailSendSchema, 'email_sends'),
    EmailFailure: connection.model('EmailFailure', emailFailureSchema, 'email_failures'),
    // Photo metadata; the image bytes are in the GridFS bucket `photos` (photo-storage.ts).
    Photo: connection.model('Photo', photoSchema, 'photo_records'),
    Block: connection.model('Block', blockSchema, 'blocks'),
    Report: connection.model('Report', reportSchema, 'reports'),
    ModerationAction: connection.model('ModerationAction', moderationActionSchema, 'moderation_actions'),
    Appeal: connection.model('Appeal', appealSchema, 'appeals'),
    BannedIdentity: connection.model('BannedIdentity', bannedIdentitySchema, 'banned_identities'),
    // Plan 15: push tokens, per-type switches and the new-message throttle.
    PushDevice: connection.model('PushDevice', pushDeviceSchema, 'push_devices'),
    NotificationPrefs: connection.model('NotificationPrefs', notificationPrefsSchema, 'notification_prefs'),
    PushThrottle: connection.model('PushThrottle', pushThrottleSchema, 'push_throttle'),
    // Plan 16: Spark Coach's spend per month (money and counts only).
    AiSpend: connection.model('AiSpend', aiSpendSchema, 'ai_spend'),
    AgeCheckSpend: connection.model('AgeCheckSpend', ageCheckSpendSchema, 'age_check_spend'),
    // Plan 17: the hourly limit on "Download your data".
    ExportRequest: connection.model('ExportRequest', exportRequestSchema, 'export_requests'),
  };
}

export type Models = ReturnType<typeof register>;

const cache = new WeakMap<Connection, Models>();

/** Registers every model on the given connection once (never on the global mongoose instance). */
export function createModels(connection: Connection): Models {
  let models = cache.get(connection);
  if (!models) {
    models = register(connection);
    cache.set(connection, models);
  }
  return models;
}

/** Explicit index build, for production where autoIndex is off (`npm run db:indexes`). */
export async function syncIndexes(models: Models): Promise<void> {
  for (const model of Object.values(models)) {
    await model.createCollection().catch(() => undefined);
    await model.createIndexes();
  }
  // Matches made before chat have no lastActivityAt; the Matches list sorts on it. Idempotent.
  await models.Match.updateMany(
    { lastActivityAt: trusted({ $exists: false }) },
    [{ $set: { lastActivityAt: '$createdAt' } }],
    { updatePipeline: true },
  );
}
