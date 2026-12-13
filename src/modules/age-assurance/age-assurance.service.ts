import { randomUUID } from 'node:crypto';
import { trusted } from 'mongoose';
import type { AppConfig } from '../../config/index.js';
import type { Models } from '../../database/models.js';
import type { AgeCheckProvider } from '../../integrations/didit/age-check.provider.js';
import type { Clock } from '../../lib/clock.js';
import { AppError, ErrorCode } from '../../lib/errors.js';
import type { Logger } from '../../lib/logger.js';
import { secondsToNextMonth, spendMonth } from '../ai/ai-budget.js';
import { ageOn, formatIsoDate, fromStoredDate, parseIsoDate } from '../profiles/age.js';
import {
  decideAgeAssurance,
  isCleared,
  outcomeOfCheck,
  type AgeReason,
  type AgeStatus,
  type StoreAgeSignal,
} from './age-assurance.rules.js';

/**
 * Age assurance (plan 22). Only the server decides: the rules run on free signals, and a check's result is
 * always re-read from the provider with the secret key (never taken from the app or a webhook body). Logs
 * carry ids and statuses only, never dates, ages or provider data.
 */

/** Per member: new checks a UTC day and in total, before support has to help. */
export const SESSIONS_PER_DAY = 3;
export const SESSIONS_TOTAL = 6;
/** How often a pending check may be re-read from the provider while the app polls. */
const REFRESH_EVERY_MS = 5_000;

interface AgeRecord {
  status?: AgeStatus;
  reason?: AgeReason;
  method?: 'document' | 'moderator';
  decidedAt?: Date;
  decidedBy?: string;
  ref?: string;
  sessionId?: string;
  checkedAt?: Date;
  sessionDay?: string;
  sessionsThatDay?: number;
  sessionsTotal?: number;
}

interface UserAgeLean {
  _id: string;
  status: string;
  ageAssurance?: AgeRecord | null;
}

export interface AgeView {
  status: AgeStatus;
}

export function createAgeAssuranceService(deps: {
  models: Models;
  provider: AgeCheckProvider;
  clock: Clock;
  logger: Logger;
  config: AppConfig['ageAssurance'];
}) {
  const { models, provider, clock, logger, config } = deps;
  const enforced = config.mode !== 'off';

  const read = (userId: string) => models.User.findById(userId, 'status ageAssurance').lean<UserAgeLean>();

  async function declaredBirthDate(userId: string): Promise<Date | null> {
    const profile = await models.Profile.findById(userId, '+birthDate').lean<{ birthDate?: Date }>();
    return profile?.birthDate ?? null;
  }

  /** Hidden from others unless cleared. Only touches an existing profile. */
  async function syncHold(userId: string, status: AgeStatus): Promise<void> {
    await models.Profile.updateOne(
      { _id: userId },
      isCleared(status) ? { $unset: { ageHold: 1 } } : { $set: { ageHold: true } },
    );
  }

  async function setStatus(
    userId: string,
    next: { status: AgeStatus; reason?: AgeReason | null; method?: 'document' | 'moderator'; by?: string },
    extra: { clearSession?: boolean } = {},
  ): Promise<void> {
    const now = clock.now();
    const set: Record<string, unknown> = { 'ageAssurance.status': next.status };
    const unset: Record<string, 1> = {};
    if (next.reason) set['ageAssurance.reason'] = next.reason;
    else if (next.reason === null) unset['ageAssurance.reason'] = 1;
    if (next.method) set['ageAssurance.method'] = next.method;
    if (next.by) set['ageAssurance.decidedBy'] = next.by;
    if (['passed', 'underage', 'needs_review', 'blocked', 'check_required'].includes(next.status))
      set['ageAssurance.decidedAt'] = now;
    if (extra.clearSession) unset['ageAssurance.sessionId'] = 1;
    await models.User.updateOne(
      { _id: userId },
      { $set: set, ...(Object.keys(unset).length ? { $unset: unset } : {}) },
    );
    await syncHold(userId, next.status);
  }

  async function deleteSessionQuietly(sessionId: string): Promise<void> {
    try {
      await provider.deleteSession(sessionId);
    } catch (error) {
      // The provider's retention setting (1 month) is the backstop; the id stays nowhere on our side.
      logger.warn({ err: error, provider: provider.name }, 'Age check session not deleted');
    }
  }

  /** The plan 22 table for one member. Only ever tightens what a person or a check has decided. */
  async function assess(
    userId: string,
    input: { storeSignal?: StoreAgeSignal; moderatorRequest?: boolean } = {},
  ): Promise<AgeStatus> {
    if (!enforced) return 'not_required';
    const [user, birthDate, openReport] = await Promise.all([
      read(userId),
      declaredBirthDate(userId),
      models.Report.exists({ targetId: userId, reason: 'underage', status: 'open' }),
    ]);
    if (!user) throw AppError.notFound('This member was not found.');
    const record = user.ageAssurance ?? {};
    const decision = decideAgeAssurance(
      {
        declaredAge: birthDate ? ageOn(fromStoredDate(birthDate), clock.now()) : null,
        storeSignal: input.storeSignal ?? 'unknown',
        openUnderageReport: Boolean(openReport),
        moderatorRequest: input.moderatorRequest ?? false,
        current: record.status ?? null,
        currentReason: record.reason ?? null,
      },
      { mode: config.mode as 'risk' | 'everyone', checkUnder: config.checkUnder },
    );
    if (decision.status !== record.status || decision.reason !== (record.reason ?? null)) {
      await setStatus(userId, { status: decision.status, reason: decision.reason });
      logger.info({ userId, status: decision.status, reason: decision.reason }, 'Age assurance assessed');
    } else {
      await syncHold(userId, decision.status);
    }
    return decision.status;
  }

  /** Applies a finished check, once (the update only matches while this session is still pending). */
  async function apply(userId: string, sessionId: string): Promise<void> {
    const decision = await provider.getDecision(sessionId);
    await models.User.updateOne({ _id: userId }, { $set: { 'ageAssurance.checkedAt': clock.now() } });
    if (!decision) {
      await claimAndSet(userId, sessionId, { status: 'check_required' }, true);
      return;
    }
    const birthDate = await declaredBirthDate(userId);
    const document = decision.documentBirthDate ? parseIsoDate(decision.documentBirthDate) : null;
    const outcome = outcomeOfCheck({
      providerStatus: decision.status,
      documentAge: document ? ageOn(document, clock.now()) : null,
      sameBirthDate: Boolean(
        document && birthDate && formatIsoDate(fromStoredDate(birthDate)) === formatIsoDate(document),
      ),
    });
    if (!outcome.status) return;
    const applied = await claimAndSet(
      userId,
      sessionId,
      {
        status: outcome.status,
        ...(outcome.status === 'check_required' ? {} : { method: 'document' as const }),
      },
      outcome.deleteSession,
    );
    if (applied && outcome.status === 'underage') {
      await models.User.updateOne(
        { _id: userId },
        { $set: { 'adultEligibility.status': 'failed', 'adultEligibility.method': 'document' } },
      );
    }
    if (applied && outcome.status === 'passed') {
      await models.User.updateOne(
        { _id: userId },
        {
          $set: {
            'adultEligibility.status': 'verified',
            'adultEligibility.method': 'document',
            'adultEligibility.verifiedAt': clock.now(),
          },
        },
      );
    }
  }

  async function claimAndSet(
    userId: string,
    sessionId: string,
    next: { status: AgeStatus; method?: 'document' },
    deleteSession: boolean,
  ): Promise<boolean> {
    const set: Record<string, unknown> = {
      'ageAssurance.status': next.status,
      'ageAssurance.decidedAt': clock.now(),
    };
    if (next.method) set['ageAssurance.method'] = next.method;
    const res = await models.User.updateOne(
      { _id: userId, 'ageAssurance.sessionId': sessionId, 'ageAssurance.status': 'pending' },
      { $set: set, ...(deleteSession ? { $unset: { 'ageAssurance.sessionId': 1 } } : {}) },
    );
    if (res.modifiedCount !== 1) return false;
    await syncHold(userId, next.status);
    logger.info({ userId, status: next.status }, 'Age check finished');
    if (deleteSession) await deleteSessionQuietly(sessionId);
    return true;
  }

  async function view(userId: string): Promise<AgeView> {
    if (!enforced) return { status: 'not_required' };
    let user = await read(userId);
    if (!user) throw AppError.notFound('This member was not found.');
    if (!user.ageAssurance?.status) {
      await assess(userId);
      user = await read(userId);
    }
    const record = user?.ageAssurance ?? {};
    if (
      record.status === 'pending' &&
      record.sessionId &&
      (!record.checkedAt || clock.now().getTime() - record.checkedAt.getTime() >= REFRESH_EVERY_MS)
    ) {
      try {
        await apply(userId, record.sessionId);
      } catch (error) {
        logger.warn({ err: error, userId }, 'Age check status not refreshed');
      }
      user = await read(userId);
    }
    return { status: user?.ageAssurance?.status ?? 'not_required' };
  }

  return {
    enforced,
    assess,
    view,

    /** Status for the request guard: assesses members who were never assessed (existing accounts). */
    async statusFor(userId: string, recorded: AgeStatus | null): Promise<AgeStatus> {
      if (!enforced) return 'not_required';
      return recorded ?? (await assess(userId));
    },

    /** POST /age-assurance/session: opens (or resumes) the member's photo-ID check. */
    async startSession(userId: string): Promise<{ sessionToken: string }> {
      if (!enforced) throw AppError.featureDisabled('Age checks are not needed right now.');
      const status = (await view(userId)).status;
      if (status === 'underage')
        throw new AppError(403, ErrorCode.UNDERAGE, 'Blinger is for adults aged 18 and over.');
      if (status === 'needs_review')
        throw new AppError(409, ErrorCode.AGE_ASSURANCE_PENDING, 'A person is checking your result.');
      if (!['check_required', 'blocked', 'pending'].includes(status))
        throw AppError.conflict('You don’t need an age check.');

      const user = await read(userId);
      const record = user?.ageAssurance ?? {};
      const now = clock.now();
      const today = now.toISOString().slice(0, 10);
      const resuming = status === 'pending' && Boolean(record.sessionId);
      if (!resuming) {
        const thatDay = record.sessionDay === today ? (record.sessionsThatDay ?? 0) : 0;
        if ((record.sessionsTotal ?? 0) >= SESSIONS_TOTAL)
          throw AppError.rateLimited(
            24 * 3600,
            'You’ve tried the age check several times. Please contact support and a person will help.',
          );
        if (thatDay >= SESSIONS_PER_DAY)
          throw AppError.rateLimited(
            24 * 3600,
            'You’ve tried the age check 3 times today. Try again tomorrow.',
          );
        if (config.monthlyBudget > 0) {
          const month = spendMonth(now);
          const spent = await models.AgeCheckSpend.findById(month, 'checks').lean<{
            checks: number;
          } | null>();
          if ((spent?.checks ?? 0) * config.pricePerCheck + config.pricePerCheck > config.monthlyBudget) {
            logger.warn({ month }, 'Age check budget reached');
            throw AppError.unavailable(
              'Checks are busy right now. Please try again tomorrow.',
              secondsToNextMonth(now),
            );
          }
        }
      }

      const ref = record.ref ?? randomUUID();
      let session: Awaited<ReturnType<AgeCheckProvider['createSession']>>;
      try {
        session = await provider.createSession({ ref });
      } catch (error) {
        // Nothing is counted against the member: their allowance only moves once Didit accepts a session.
        logger.error({ err: error, userId }, 'Age check session not started');
        throw AppError.unavailable('Age checks are unavailable right now. Please try again later.', 300);
      }
      const isNew = session.sessionId !== record.sessionId;
      if (isNew) {
        const thatDay = record.sessionDay === today ? (record.sessionsThatDay ?? 0) : 0;
        await models.AgeCheckSpend.updateOne(
          { _id: spendMonth(now) },
          { $inc: { checks: 1 } },
          { upsert: true },
        );
        await models.User.updateOne(
          { _id: userId },
          {
            $set: {
              'ageAssurance.ref': ref,
              'ageAssurance.sessionId': session.sessionId,
              'ageAssurance.status': 'pending',
              'ageAssurance.sessionDay': today,
              'ageAssurance.sessionsThatDay': thatDay + 1,
              'ageAssurance.sessionsTotal': (record.sessionsTotal ?? 0) + 1,
            },
            // A new check is read from the provider on the next poll, whatever the last check's timing.
            $unset: { 'ageAssurance.checkedAt': 1 },
          },
        );
        await syncHold(userId, 'pending');
        logger.info({ userId }, 'Age check started');
      }
      return { sessionToken: session.sessionToken };
    },

    /** POST /age-assurance/signal: the store's age range, used for this decision and not kept. */
    async storeSignal(userId: string, signal: StoreAgeSignal): Promise<AgeView> {
      await assess(userId, { storeSignal: signal });
      return view(userId);
    },

    /** A verified webhook: re-reads the decision from the provider and applies it. */
    async onWebhook(sessionId: string): Promise<void> {
      const user = await models.User.findOne({ 'ageAssurance.sessionId': sessionId }, '_id').lean<{
        _id: string;
      }>();
      if (!user) return; // already applied and deleted, or not ours
      await apply(user._id, sessionId);
    },

    /** A report with the `underage` category: pauses the member until they pass (unless already passed). */
    async onUnderageReport(targetId: string): Promise<void> {
      if (!enforced) return;
      await assess(targetId);
    },

    /** Account deletion: the provider's copy goes too. */
    async forget(userId: string): Promise<void> {
      const user = await read(userId);
      const sessionId = user?.ageAssurance?.sessionId;
      if (sessionId) await deleteSessionQuietly(sessionId);
    },

    // ---------------------------------------------------------------- moderator side (CLI only)

    /** Members whose approved ID didn't match their declared birthday, oldest first. */
    async reviews(): Promise<{ memberId: string; since: Date }[]> {
      const rows = await models.User.find(
        { 'ageAssurance.status': 'needs_review' },
        '_id ageAssurance.decidedAt',
      ).lean<{ _id: string; ageAssurance?: { decidedAt?: Date } }[]>();
      return rows
        .map((r) => ({ memberId: r._id, since: r.ageAssurance?.decidedAt ?? new Date(0) }))
        .sort((a, b) => a.since.getTime() - b.since.getTime());
    },

    /** `mod age-decide`: a person's decision after reading the check in the provider's console. */
    async decide(
      memberId: string,
      outcome: 'pass' | 'underage' | 'retry',
      moderator: string,
    ): Promise<AgeStatus> {
      const user = await read(memberId);
      if (user?.ageAssurance?.status !== 'needs_review')
        throw AppError.conflict('This member has no age check waiting for a person.');
      const status: AgeStatus =
        outcome === 'pass' ? 'passed' : outcome === 'underage' ? 'underage' : 'check_required';
      await setStatus(memberId, { status, method: 'moderator', by: moderator }, { clearSession: true });
      if (status === 'underage')
        await models.User.updateOne(
          { _id: memberId },
          { $set: { 'adultEligibility.status': 'failed', 'adultEligibility.method': 'moderator' } },
        );
      if (user.ageAssurance.sessionId) await deleteSessionQuietly(user.ageAssurance.sessionId);
      logger.info({ memberId, status }, 'Age check decided by a moderator');
      return status;
    },

    /** `mod age-recheck`: sends a member (even one who passed) back to a check. */
    async recheck(memberId: string, moderator: string): Promise<AgeStatus> {
      if (!enforced) throw AppError.featureDisabled('Age assurance is off (AGE_ASSURANCE_MODE=off).');
      const user = await read(memberId);
      if (!user) throw AppError.notFound('This member was not found.');
      if (user.ageAssurance?.status === 'passed') {
        await models.User.updateOne(
          { _id: memberId },
          {
            $set: {
              'ageAssurance.status': 'check_required',
              'ageAssurance.reason': 'moderator',
              'ageAssurance.decidedBy': moderator,
              'ageAssurance.sessionsTotal': 0,
            },
          },
        );
        await syncHold(memberId, 'check_required');
        return 'check_required';
      }
      await models.User.updateOne(
        { _id: memberId },
        { $set: { 'ageAssurance.decidedBy': moderator, 'ageAssurance.sessionsTotal': 0 } },
      );
      return assess(memberId, { moderatorRequest: true });
    },

    /** `npm run age:reassess`: runs the rules for every active or suspended member. */
    async reassessAll(): Promise<Record<string, number>> {
      const counts: Record<string, number> = {};
      if (!enforced) return counts;
      const cursor = models.User.find({ status: trusted({ $in: ['active', 'suspended'] }) }, '_id')
        .lean<{ _id: string }>()
        .cursor();
      for await (const u of cursor) {
        const status = await assess(u._id);
        counts[status] = (counts[status] ?? 0) + 1;
      }
      return counts;
    },

    /** `npm run age:pass-review`: the App Review account, set by a person and never by a skipped check. */
    async passAccount(email: string): Promise<boolean> {
      const res = await models.User.updateOne(
        { verifiedEmail: email.trim().toLowerCase(), status: trusted({ $ne: 'deleted' }) },
        {
          $set: {
            'ageAssurance.status': 'passed',
            'ageAssurance.method': 'moderator',
            'ageAssurance.decidedBy': 'review-account',
            'ageAssurance.decidedAt': clock.now(),
          },
          $unset: { 'ageAssurance.reason': 1 },
        },
      );
      if (res.matchedCount !== 1) return false;
      const user = await models.User.findOne({ verifiedEmail: email.trim().toLowerCase() }, '_id').lean<{
        _id: string;
      }>();
      if (user) await syncHold(user._id, 'passed');
      return true;
    },
  };
}

export type AgeAssuranceService = ReturnType<typeof createAgeAssuranceService>;
