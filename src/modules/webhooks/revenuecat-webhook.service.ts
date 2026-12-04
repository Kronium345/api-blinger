import { createHash, timingSafeEqual } from 'node:crypto';
import { z } from 'zod';
import type { Models } from '../../database/models.js';
import { enqueue, isDuplicateKey } from '../../jobs/outbox.js';
import type { RevenueCatEnvironment } from '../../integrations/revenuecat/revenuecat.provider.js';
import type { Clock } from '../../lib/clock.js';
import { AppError, ErrorCode } from '../../lib/errors.js';
import type { Logger } from '../../lib/logger.js';
import type { SubscriptionsService } from '../subscriptions/subscriptions.service.js';
import type { UsersService } from '../users/users.service.js';

export const RECONCILE_JOB = 'revenuecat.reconcile';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const idList = z.array(z.string().max(200)).max(50).nullish();

/**
 * Documented RevenueCat webhook shape, parsed leniently: unknown and future fields are allowed
 * (RevenueCat adds them without a version change); only what we use is validated.
 */
export const webhookBodySchema = z.object({
  api_version: z.string().max(20).optional(),
  event: z.looseObject({
    id: z.string().min(1).max(200),
    type: z.string().min(1).max(64),
    environment: z.string().max(20).nullish(),
    app_id: z.string().max(200).nullish(),
    app_user_id: z.string().max(200).nullish(),
    original_app_user_id: z.string().max(200).nullish(),
    aliases: idList,
    transferred_from: idList,
    transferred_to: idList,
    event_timestamp_ms: z.number().nullish(),
  }),
});

export type WebhookBody = z.infer<typeof webhookBodySchema>;

/** Constant-time comparison that is also safe for unequal lengths (compares fixed-size digests). */
export function safeEqual(received: string, expected: string): boolean {
  const a = createHash('sha256').update(received).digest();
  const b = createHash('sha256').update(expected).digest();
  return timingSafeEqual(a, b) && received.length === expected.length;
}

export function createRevenueCatWebhookService(deps: {
  models: Models;
  users: UsersService;
  subscriptions: SubscriptionsService;
  clock: Clock;
  logger: Logger;
  environment: RevenueCatEnvironment;
  expectedAuthorization: string | undefined;
  allowedAppIds: string[];
}) {
  const { models, clock } = deps;
  const log = deps.logger.child({ component: 'revenuecat-webhook' });

  return {
    /** Throws 401 for a missing/wrong Authorization header; 503 if the secret is not configured. */
    authenticate(authorization: string | undefined): void {
      if (!deps.expectedAuthorization) {
        // Fail closed; RevenueCat retries, so events are not lost while this is being configured.
        throw AppError.unavailable('Webhook receiver is not configured.');
      }
      if (!authorization || !safeEqual(authorization, deps.expectedAuthorization)) {
        throw new AppError(401, ErrorCode.UNAUTHENTICATED, 'Invalid webhook authorization.');
      }
    },

    /**
     * Persist the event and its reconcile job in one transaction, then the caller returns 200.
     * Duplicates return normally without new work. Persistence failure throws (-> 5xx -> RevenueCat retries).
     */
    async receive(body: WebhookBody): Promise<{ outcome: 'queued' | 'duplicate' | 'ignored' }> {
      const event = body.event;
      const now = clock.now();
      const environment = (event.environment ?? '').toLowerCase();
      const billingIds = [
        ...new Set(
          [
            event.app_user_id,
            event.original_app_user_id,
            ...(event.aliases ?? []),
            ...(event.transferred_from ?? []),
            ...(event.transferred_to ?? []),
          ].filter(
            (id): id is string => typeof id === 'string' && UUID.test(id), // our billing IDs; anonymous IDs are skipped
          ),
        ),
      ].slice(0, 20);

      let ignoredReason: string | undefined;
      if (event.type === 'TEST') ignoredReason = 'test event';
      else if (environment !== deps.environment)
        ignoredReason = `environment ${environment || 'missing'} not handled here`;
      else if (deps.allowedAppIds.length > 0 && event.app_id && !deps.allowedAppIds.includes(event.app_id)) {
        ignoredReason = 'app_id not allowed';
      } else if (billingIds.length === 0) ignoredReason = 'no billing IDs in event';

      const record = {
        provider: 'revenuecat' as const,
        eventId: event.id,
        environment: environment || 'unknown',
        type: event.type,
        appId: event.app_id ?? undefined,
        billingIds,
        eventTimestamp:
          typeof event.event_timestamp_ms === 'number' ? new Date(event.event_timestamp_ms) : undefined,
        receivedAt: now,
      };
      const meta = { eventId: event.id, eventType: event.type, environment: record.environment };

      const session = await models.BillingEvent.db.startSession();
      try {
        await session.withTransaction(async () => {
          await models.BillingEvent.create(
            [{ ...record, status: ignoredReason ? 'ignored' : 'pending', note: ignoredReason }],
            {
              session,
            },
          );
          if (!ignoredReason) {
            await enqueue(
              models,
              {
                key: `rc-event:${record.environment}:${event.id}`,
                type: RECONCILE_JOB,
                payload: { eventId: event.id, environment: record.environment, billingIds },
              },
              now,
              session,
            );
          }
        });
      } catch (error) {
        if (isDuplicateKey(error)) {
          log.info(meta, 'Duplicate RevenueCat event ignored');
          return { outcome: 'duplicate' };
        }
        throw error;
      } finally {
        await session.endSession();
      }

      if (ignoredReason) {
        log.info({ ...meta, reason: ignoredReason }, 'RevenueCat event recorded and ignored');
        return { outcome: 'ignored' };
      }
      log.info(meta, 'RevenueCat event queued');
      return { outcome: 'queued' };
    },

    /**
     * Job handler. Reconciles each billing ID from RevenueCat's current snapshot (not from the event),
     * so duplicates and out-of-order delivery converge on the same state. Unknown or deleted billing IDs
     * are quarantined: they never create accounts.
     */
    async reconcile(payload: Record<string, unknown>): Promise<void> {
      const eventId = String(payload.eventId);
      const environment = String(payload.environment);
      const billingIds = Array.isArray(payload.billingIds) ? payload.billingIds.map(String) : [];
      const quarantined: string[] = [];

      for (const billingId of billingIds) {
        const user = await deps.users.findByBillingId(billingId);
        if (!user || user.status === 'deleted') {
          quarantined.push(billingId);
          continue;
        }
        await deps.subscriptions.refresh(billingId, 'webhook'); // throws -> job retries with backoff
      }

      const reconciled = billingIds.length - quarantined.length;
      await models.BillingEvent.updateOne(
        { provider: 'revenuecat', environment, eventId },
        {
          $set: {
            status: reconciled === 0 ? 'quarantined' : 'processed',
            note: quarantined.length ? `${quarantined.length} unknown or deleted billing ID(s)` : undefined,
          },
        },
      );
      if (quarantined.length)
        log.warn({ eventId, quarantined: quarantined.length }, 'RevenueCat event had unknown billing IDs');
    },
  };
}

export type RevenueCatWebhookService = ReturnType<typeof createRevenueCatWebhookService>;
