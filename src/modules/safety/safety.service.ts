import { trusted, Types } from 'mongoose';
import type { Models } from '../../database/models.js';
import { isDuplicateKey } from '../../jobs/outbox.js';
import type { Clock } from '../../lib/clock.js';
import { AppError } from '../../lib/errors.js';
import type { Logger } from '../../lib/logger.js';
import { ICEBREAKER_BY_ID } from '../matches/icebreaker-prompts.js';
import { canonicalPair } from '../matching/matching.model.js';
import type { PhotosService } from '../photos/photos.service.js';
import type { CurrentUser } from '../users/users.service.js';
import type { REPORT_REASONS } from './safety.model.js';

export type ReportReason = (typeof REPORT_REASONS)[number];

/** Block, unblock and report. Free for everyone, always. */
export function createSafetyService(deps: {
  models: Models;
  clock: Clock;
  logger: Logger;
  photos: Pick<PhotosService, 'retainForReport'>;
  /** Plan 22: an underage report pauses the member until they pass an age check. */
  onUnderageReport?: (targetId: string) => Promise<void>;
}) {
  const { models, clock } = deps;

  async function block(user: CurrentUser, targetId: string) {
    if (targetId === user.id) throw AppError.unprocessable('You cannot block yourself.');
    if (!(await models.User.exists({ _id: targetId }))) throw AppError.notFound('This member was not found.');
    try {
      await models.Block.create([{ blockerId: user.id, blockedId: targetId }]);
    } catch (error) {
      if (!isDuplicateKey(error)) throw error; // already blocked: idempotent
    }
    // An existing match ends immediately, for both people, and its Break the Ice answers go with it.
    const match = await models.Match.findOneAndUpdate(
      { ...canonicalPair(user.id, targetId), endedAt: null },
      { $set: { endedAt: clock.now(), endedReason: 'blocked' } },
      { projection: { _id: 1 } },
    ).lean<{ _id: string } | null>();
    if (match) {
      await Promise.all([
        models.IcebreakerResponse.deleteMany({ matchId: match._id }),
        models.Message.deleteMany({ matchId: match._id }),
      ]);
    }
    return { blockedId: targetId };
  }

  /** The target's Break the Ice answer in an active match, only if the reporter had seen it (both answered). */
  async function revealedAnswer(reporterId: string, targetId: string) {
    const match = await models.Match.findOne(
      { ...canonicalPair(reporterId, targetId), endedAt: null },
      '_id icebreakerPromptId',
    ).lean<{ _id: string; icebreakerPromptId?: string }>();
    if (!match) return null;
    const rows = await models.IcebreakerResponse.find(
      { matchId: match._id },
      'memberId promptId answer',
    ).lean<{ memberId: string; promptId: string; answer: string }[]>();
    const theirs = rows.find((r) => r.memberId === targetId);
    if (!theirs || !rows.some((r) => r.memberId === reporterId)) return null;
    return {
      icebreakerQuestion: ICEBREAKER_BY_ID.get(theirs.promptId) ?? '',
      icebreakerAnswer: theirs.answer,
    };
  }

  /** Context for a reported message: it plus up to 10 before it, oldest first. 404 if it isn't theirs to you. */
  async function messageEvidence(reporterId: string, targetId: string, messageId: string) {
    const match = await models.Match.findOne(
      { ...canonicalPair(reporterId, targetId), endedAt: null },
      '_id',
    ).lean<{ _id: string }>();
    const reported = match
      ? await models.Message.findOne({
          _id: new Types.ObjectId(messageId),
          matchId: match._id,
          senderId: targetId,
        }).lean<{ _id: Types.ObjectId; createdAt: Date; senderId: string; body: string }>()
      : null;
    if (!match || !reported) throw AppError.notFound('This message was not found.');
    const before = await models.Message.find({
      matchId: match._id,
      $or: [
        { createdAt: trusted({ $lt: reported.createdAt }) },
        { createdAt: reported.createdAt, _id: trusted({ $lt: reported._id }) },
      ],
    })
      .sort({ createdAt: -1, _id: -1 })
      .limit(10)
      .lean<{ senderId: string; body: string; createdAt: Date }[]>();
    return [...before.reverse(), reported].map((m) => ({
      from: m.senderId === targetId ? ('reported' as const) : ('reporter' as const),
      body: m.body,
      sentAt: m.createdAt,
    }));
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
    async report(
      user: CurrentUser,
      input: { targetId: string; reason: ReportReason; details?: string; messageId?: string },
    ) {
      if (input.targetId === user.id) throw AppError.unprocessable('You cannot report yourself.');
      if (!(await models.User.exists({ _id: input.targetId })))
        throw AppError.notFound('This member was not found.');
      const answer = await revealedAnswer(user.id, input.targetId);
      const messages = input.messageId
        ? await messageEvidence(user.id, input.targetId, input.messageId)
        : null;
      const photoIds = await deps.photos.retainForReport(input.targetId);
      const evidence =
        answer || messages || photoIds.length
          ? { ...answer, ...(messages ? { messages } : {}), ...(photoIds.length ? { photoIds } : {}) }
          : null;
      const [report] = await models.Report.create([
        {
          reporterId: user.id,
          targetId: input.targetId,
          reason: input.reason,
          ...(input.details ? { details: input.details } : {}),
          ...(evidence ? { evidence } : {}),
        },
      ]);
      await block(user, input.targetId);
      if (input.reason === 'underage') await deps.onUnderageReport?.(input.targetId);
      deps.logger.info(
        { reportId: report?._id, reason: input.reason, withMessages: messages?.length ?? 0 },
        'Report received',
      );
      return { reportId: String(report?._id), status: 'received' as const };
    },
  };
}

export type SafetyService = ReturnType<typeof createSafetyService>;
