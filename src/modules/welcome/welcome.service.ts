import { Client, Receiver } from '@upstash/qstash';
import type { AppConfig } from '../../config/index.js';
import type { Models } from '../../database/models.js';
import type { Clock } from '../../lib/clock.js';
import type { Logger } from '../../lib/logger.js';
import type { Mailer } from '../../lib/mailer/mailer.js';
import { buildWelcomeEmail } from './welcome-email.js';

/**
 * Plan 19: the welcome email.
 * 1. The first profile save queues outbox job WELCOME_EMAIL_JOB { userId } in its transaction.
 * 2. The worker publishes { userId } to QStash, which calls POST /api/v1/jobs/welcome-email (signed).
 *    Without QStash (no token, or no public https API URL, as in local development) it sends directly.
 * 3. deliver() re-reads the account, claims `welcomeEmailSentAt` and sends through the Gmail mailer.
 * QStash only ever sees the user id. Logs carry the user id and outcome, never the address or name.
 */
export const WELCOME_EMAIL_JOB = 'welcome-email';
export const WELCOME_ROUTE_PATH = '/api/v1/jobs/welcome-email';

export type WelcomeOutcome = 'sent' | 'skipped';

/** Publishes the job to QStash. Tests pass a fake. */
export interface WelcomePublisher {
  publish(input: { url: string; body: { userId: string }; deduplicationId: string }): Promise<void>;
}

export function createQstashPublisher(config: AppConfig['qstash']): WelcomePublisher | null {
  if (!config.token) return null;
  const client = new Client({ token: config.token, baseUrl: config.url });
  return {
    async publish({ url, body, deduplicationId }) {
      await client.publishJSON({ url, body, deduplicationId, retries: 5 });
    },
  };
}

/** A public https origin QStash can reach (never localhost or a private address). */
export function publicHttpsOrigin(raw: string | undefined): string | null {
  if (!raw) return null;
  try {
    const url = new URL(raw);
    if (url.protocol !== 'https:') return null;
    if (/^(localhost|127\.|10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|\[?::1\]?$)/.test(url.hostname))
      return null;
    return url.origin;
  } catch {
    return null;
  }
}

export function createWelcomeService(deps: {
  models: Models;
  clock: Clock;
  logger: Logger;
  mailer: Mailer | null;
  config: Pick<AppConfig, 'publicApiUrl' | 'qstash' | 'welcomeEmail'>;
  publisher: WelcomePublisher | null;
}) {
  const { models, clock, logger, mailer, config } = deps;
  const origin = publicHttpsOrigin(config.publicApiUrl);
  const routeUrl = origin ? `${origin}${WELCOME_ROUTE_PATH}` : null;
  const keys = config.qstash.signingKeys;
  const receiver = keys ? new Receiver({ currentSigningKey: keys.current, nextSigningKey: keys.next }) : null;
  const viaQstash = Boolean(deps.publisher && routeUrl && receiver);

  async function deliver(userId: string): Promise<WelcomeOutcome> {
    const skip = (reason: string): WelcomeOutcome => {
      logger.info({ userId, outcome: 'skipped', reason }, 'welcome.email');
      return 'skipped';
    };
    if (!config.welcomeEmail.enabled) return skip('disabled');
    if (!mailer) return skip('mail-off');
    const user = await models.User.findById(userId)
      .select('+verifiedEmail status welcomeEmailSentAt')
      .lean<{ verifiedEmail?: string; status: string; welcomeEmailSentAt?: Date } | null>();
    if (!user || user.status !== 'active') return skip('not-active');
    if (!user.verifiedEmail) return skip('no-address');
    if (user.welcomeEmailSentAt) return skip('already-sent');
    const profile = await models.Profile.findById(userId)
      .select('displayName isFixture')
      .lean<{ displayName: string; isFixture: boolean } | null>();
    if (!profile || profile.isFixture) return skip('no-profile');

    // Claim first, so a QStash redelivery or a second worker never sends twice.
    const claim = await models.User.updateOne(
      { _id: userId, welcomeEmailSentAt: null },
      { $set: { welcomeEmailSentAt: clock.now() } },
    );
    if (claim.modifiedCount === 0) return skip('already-sent');
    const email = buildWelcomeEmail({ firstName: profile.displayName, logoUrl: config.welcomeEmail.logoUrl });
    try {
      await mailer.send({ to: user.verifiedEmail, ...email });
    } catch (error) {
      await models.User.updateOne({ _id: userId }, { $unset: { welcomeEmailSentAt: 1 } });
      logger.warn({ userId, outcome: 'failed' }, 'welcome.email');
      throw error;
    }
    logger.info({ userId, outcome: 'sent' }, 'welcome.email');
    return 'sent';
  }

  return {
    /** Whether the signed route accepts calls (signing keys set and a public https API URL). */
    acceptsCalls: Boolean(receiver && routeUrl),
    viaQstash,
    deliver,

    /** Outbox handler: hand over to QStash, or send here when QStash can't reach this server. */
    async handleJob(payload: Record<string, unknown>): Promise<void> {
      const userId = String(payload.userId);
      if (viaQstash && deps.publisher && routeUrl) {
        await deps.publisher.publish({
          url: routeUrl,
          body: { userId },
          deduplicationId: `welcome-${userId}`,
        });
        logger.info({ userId, outcome: 'queued' }, 'welcome.email');
        return;
      }
      await deliver(userId);
    },

    /** Checks `Upstash-Signature` against the raw body and this exact route URL. */
    async verify(signature: string | undefined, body: string): Promise<boolean> {
      if (!receiver || !routeUrl || !signature) return false;
      try {
        return await receiver.verify({ signature, body, url: routeUrl });
      } catch {
        return false;
      }
    },
  };
}

export type WelcomeService = ReturnType<typeof createWelcomeService>;
