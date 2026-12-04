import { trusted } from 'mongoose';
import type { Models } from '../../database/models.js';
import { isDuplicateKey } from '../../jobs/outbox.js';
import type { Clock } from '../../lib/clock.js';
import { AppError } from '../../lib/errors.js';
import type { Logger } from '../../lib/logger.js';
import { canonicalPair } from '../matching/matching.model.js';
import type { CurrentUser } from '../users/users.service.js';
import type { REPORT_REASONS } from './safety.model.js';

export type ReportReason = (typeof REPORT_REASONS)[number];

/** Block, unblock and report. Free for everyone, always. */
export function createSafetyService(deps: { models: Models; clock: Clock; logger: Logger }) {
  const { models, clock } = deps;

  async function block(user: CurrentUser, targetId: string) {
    if (targetId === user.id) throw AppError.unprocessable('You cannot block yourself.');
    if (!(await models.User.exists({ _id: targetId }))) throw AppError.notFound('This member was not found.');
    try {
      await models.Block.create([{ blockerId: user.id, blockedId: targetId }]);
    } catch (error) {
      if (!isDuplicateKey(error)) throw error; // already blocked: idempotent
    }
    // An existing match ends immediately, for both people.
    await models.Match.updateOne(
      { ...canonicalPair(user.id, targetId), endedAt: null },
      { $set: { endedAt: clock.now(), endedReason: 'blocked' } },
    );
    return { blockedId: targetId };
  }

  return {
    block,

    async unblock(user: CurrentUser, targetId: string) {
      await models.Block.deleteOne({ blockerId: user.id, blockedId: targetId });
    },

    async list(user: CurrentUser) {
      const rows = await models.Block.find({ blockerId: user.id }, 'blockedId createdAt')
        .sort({ createdAt: -1 })
        .limit(200)
        .lean<{ blockedId: string; createdAt: Date }[]>();
      const names = await models.Profile.find(
        { _id: trusted({ $in: rows.map((r) => r.blockedId) }) },
        'displayName',
      ).lean<{ _id: string; displayName: string }[]>();
      const byId = new Map(names.map((n) => [n._id, n.displayName]));
      return rows.map((r) => ({
        blockedId: r.blockedId,
        displayName: byId.get(r.blockedId) ?? null,
        blockedAt: r.createdAt.toISOString(),
      }));
    },

    /** Stores the report for moderation and blocks the member, so the reporter never sees them again. */
    async report(user: CurrentUser, input: { targetId: string; reason: ReportReason; details?: string }) {
      if (input.targetId === user.id) throw AppError.unprocessable('You cannot report yourself.');
      if (!(await models.User.exists({ _id: input.targetId })))
        throw AppError.notFound('This member was not found.');
      const [report] = await models.Report.create([
        {
          reporterId: user.id,
          targetId: input.targetId,
          reason: input.reason,
          ...(input.details ? { details: input.details } : {}),
        },
      ]);
      await block(user, input.targetId);
      deps.logger.info({ reportId: report?._id, reason: input.reason }, 'Report received');
      return { reportId: String(report?._id), status: 'received' as const };
    },
  };
}

export type SafetyService = ReturnType<typeof createSafetyService>;
