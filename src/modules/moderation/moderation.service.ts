import { trusted } from 'mongoose';
import type { AppConfig } from '../../config/index.js';
import type { Models } from '../../database/models.js';
import { isDuplicateKey } from '../../jobs/outbox.js';
import type { Clock } from '../../lib/clock.js';
import { AppError, ErrorCode } from '../../lib/errors.js';
import type { Logger } from '../../lib/logger.js';
import type { PhotosService } from '../photos/photos.service.js';
import { isAcceptableText } from '../profiles/text-guards.js';
import type { CurrentUser, UsersService } from '../users/users.service.js';
import type { BanList } from './ban-list.js';
import type { ActionKind, AppealStatus, PolicyCategory, RemovablePart } from './moderation.model.js';

/**
 * Moderation and appeals (plan 14). The moderator side is called only by `scripts/mod.ts` (no HTTP
 * routes); the member side backs `GET /moderation/me`, notices and appeals. Logs carry ids, kinds and
 * categories only, never profile text, report details, notes or appeal text.
 */

const DAY_MS = 24 * 60 * 60 * 1000;

interface ActionLean {
  _id: string;
  memberId: string;
  kind: ActionKind;
  category?: PolicyCategory;
  part?: RemovablePart;
  photoId?: string;
  reportIds: string[];
  endsAt?: Date;
  banFinalizeAt?: Date;
  finalizedAt?: Date;
  endedAt?: Date;
  moderator: string;
  note?: string;
  seenAt?: Date;
  createdAt: Date;
}

interface AppealLean {
  _id: string;
  actionId: string;
  memberId: string;
  text: string;
  via: 'app' | 'email';
  status: AppealStatus;
  reply?: string;
  decidedAt?: Date;
  decidedBy?: string;
  seenAt?: Date;
  createdAt: Date;
}

interface ReportLean {
  _id: string;
  reporterId: string;
  targetId: string;
  reason: string;
  details?: string;
  evidence?: {
    icebreakerQuestion?: string;
    icebreakerAnswer?: string;
    photoIds?: string[];
    messages?: { from: 'reporter' | 'reported'; body: string; sentAt: Date }[];
  };
  status: string;
  actionId?: string;
  createdAt: Date;
  closedAt?: Date;
}

/** Queue groups, in the order they're handled (plan 14). */
export const QUEUE_GROUPS = ['underage', 'age', 'appeal', 'serious', 'report', 'ghosting', 'photos'] as const;
export type QueueGroup = (typeof QUEUE_GROUPS)[number];

export interface QueueItem {
  group: QueueGroup;
  /** Member id for cases and ghosting flags, appeal id for appeals; empty for the photo batch. */
  id: string;
  summary: string;
  since: Date;
}

const SERIOUS = new Set(['harassment', 'scam']);

/** Pure: report cases, appeals, flags and the photo batch, in handling order, oldest first in each group. */
export function orderQueue(items: QueueItem[]): QueueItem[] {
  const rank = (g: QueueGroup) => QUEUE_GROUPS.indexOf(g);
  return [...items].sort((a, b) => rank(a.group) - rank(b.group) || a.since.getTime() - b.since.getTime());
}

/** Pure: the group of a case from the reasons of its open reports. */
export function caseGroup(reasons: string[]): QueueGroup {
  if (reasons.includes('underage')) return 'underage';
  if (reasons.some((r) => SERIOUS.has(r))) return 'serious';
  return 'report';
}

export function createModerationService(deps: {
  models: Models;
  clock: Clock;
  logger: Logger;
  config: AppConfig['moderation'];
  users: UsersService;
  photos: PhotosService;
  bans: BanList;
  /** Plan 15: queues the fixed "update about your account" push (best effort). */
  notify?: { accountUpdate(memberId: string, ref: string): Promise<void> };
}) {
  const { models, clock, logger, config, users, photos, bans } = deps;
  const notifyMember = (memberId: string, ref: string) =>
    deps.notify?.accountUpdate(memberId, ref).catch((error: unknown) => {
      logger.warn({ err: error, memberId }, 'Could not queue the account push');
    });
  const expiresAt = (from: Date) => new Date(from.getTime() + config.retentionMs);
  const memberOf = (id: string) => ({ $or: [{ userA: id }, { userB: id }] });

  /** The member's current suspension or ban, if any. */
  const activeRestriction = (memberId: string) =>
    models.ModerationAction.findOne({ memberId, kind: trusted({ $in: ['suspend', 'ban'] }), endedAt: null })
      .sort({ createdAt: -1 })
      .lean<ActionLean>();

  async function record(
    memberId: string,
    kind: ActionKind,
    moderator: string,
    fields: Partial<Omit<ActionLean, '_id' | 'memberId' | 'kind' | 'moderator' | 'createdAt' | 'reportIds'>>,
    close: { reports: 'actioned' | 'dismissed' | null; ghosting: boolean },
  ): Promise<ActionLean> {
    const now = clock.now();
    const open = close.reports
      ? await models.Report.find({ targetId: memberId, status: 'open' }, '_id').lean<{ _id: string }[]>()
      : [];
    const [doc] = await models.ModerationAction.create([
      {
        memberId,
        kind,
        moderator,
        reportIds: open.map((r) => r._id),
        ...(close.ghosting ? { ghostingFlag: true } : {}),
        ...fields,
        expiresAt: expiresAt(now),
      },
    ]);
    if (!doc) throw new Error('moderation action create returned nothing');
    const action = doc.toObject() as unknown as ActionLean;
    if (open.length && close.reports) {
      await models.Report.updateMany(
        { _id: trusted({ $in: action.reportIds }), status: 'open' },
        { $set: { status: close.reports, actionId: action._id, closedAt: now } },
      );
    }
    if (close.ghosting) await models.GhostingReview.deleteOne({ _id: memberId });
    logger.info(
      { actionId: action._id, kind, category: fields.category ?? null, reports: action.reportIds.length },
      'Moderation action recorded',
    );
    // Members see warnings, removals, suspensions and pending bans (dismiss and restore are internal).
    if (kind === 'warn' || kind === 'remove' || kind === 'suspend' || kind === 'ban') {
      await notifyMember(memberId, action._id);
    }
    return action;
  }

  async function requireMember(memberId: string) {
    const user = await models.User.findById(memberId, 'status createdAt').lean<{
      _id: string;
      status: string;
      createdAt: Date;
    }>();
    if (!user || user.status === 'deleted' || user.status === 'deleting') {
      throw AppError.notFound('This member was not found (or their account is being deleted).');
    }
    return user;
  }

  /** Suspend and ban: hidden at once, every active match ends (as on unmatch), likes stay. */
  async function restrict(memberId: string) {
    const now = clock.now();
    await models.User.updateOne(
      { _id: memberId, status: trusted({ $in: ['pending', 'active', 'suspended'] }) },
      { $set: { status: 'suspended' } },
    );
    await models.Profile.updateOne({ _id: memberId }, { $set: { visible: false } });
    const active = await models.Match.find({ ...memberOf(memberId), endedAt: null }, '_id').lean<
      { _id: string }[]
    >();
    const ids = active.map((m) => m._id);
    if (ids.length) {
      await models.Match.updateMany(
        { _id: trusted({ $in: ids }), endedAt: null },
        { $set: { endedAt: now, endedReason: 'moderated' } },
      );
      await Promise.all([
        models.IcebreakerResponse.deleteMany({ matchId: trusted({ $in: ids }) }),
        models.Message.deleteMany({ matchId: trusted({ $in: ids }) }),
      ]);
    }
    // A new restriction replaces the old one (e.g. a suspension turned into a ban).
    const previous = await models.ModerationAction.find(
      { memberId, kind: trusted({ $in: ['suspend', 'ban'] }), endedAt: null },
      '_id',
    ).lean<{ _id: string }[]>();
    return { previous: previous.map((p) => p._id), matchesEnded: ids.length };
  }

  async function endRestrictions(ids: string[], at: Date) {
    if (ids.length) {
      await models.ModerationAction.updateMany(
        { _id: trusted({ $in: ids }), endedAt: null },
        { $set: { endedAt: at } },
      );
    }
  }

  async function finalize(action: ActionLean): Promise<boolean> {
    if (!bans.configured) throw new Error('MODERATION_HASH_SECRET is not set: bans cannot be finalised.');
    const identity = await models.User.findById(action.memberId)
      .select('+providerIssuer +providerSubject +verifiedEmail status')
      .lean<{ providerIssuer: string; providerSubject: string; verifiedEmail?: string; status: string }>();
    const now = clock.now();
    if (identity && identity.status !== 'deleted') {
      const hashes = bans.hashesFor(identity);
      for (const _id of hashes) {
        try {
          await models.BannedIdentity.create([
            { _id, actionId: action._id, bannedAt: now, expiresAt: expiresAt(now) },
          ]);
        } catch (error) {
          if (!isDuplicateKey(error)) throw error;
        }
      }
      if (identity.status !== 'deleting') await users.requestDeletion(action.memberId);
      // Same work as the deletion job, done now (the job finds it finished and returns).
      await photos.deleteAllFor(action.memberId);
      await users.processDeletion(action.memberId);
    }
    const done = await models.ModerationAction.updateOne(
      { _id: action._id, finalizedAt: null },
      { $set: { finalizedAt: now } },
    );
    logger.info({ actionId: action._id }, 'Ban finalised');
    return done.modifiedCount === 1;
  }

  return {
    // ---------------------------------------------------------------- member side

    /** GET /moderation/me: the member's own state, never who reported or the moderator. */
    async me(user: CurrentUser) {
      const [restriction, notices, outcomes] = await Promise.all([
        user.status === 'suspended' ? activeRestriction(user.id) : Promise.resolve(null),
        models.ModerationAction.find({
          memberId: user.id,
          kind: trusted({ $in: ['warn', 'remove'] }),
          seenAt: null,
        })
          .sort({ createdAt: 1 })
          .lean<ActionLean[]>(),
        models.Appeal.find({ memberId: user.id, status: trusted({ $ne: 'open' }), seenAt: null })
          .sort({ decidedAt: 1 })
          .lean<AppealLean[]>(),
      ]);
      const appealFor = async (actionId: string) =>
        models.Appeal.findOne({ actionId }, 'status reply').lean<{ status: AppealStatus; reply?: string }>();
      const appealView = (a: { status: AppealStatus; reply?: string } | null) =>
        a ? { status: a.status, reply: a.reply ?? null } : null;

      let action = null;
      if (restriction) {
        action = {
          id: restriction._id,
          kind: restriction.kind as 'suspend' | 'ban',
          category: restriction.category ?? 'other',
          endsAt:
            (restriction.kind === 'ban' ? restriction.banFinalizeAt : restriction.endsAt)?.toISOString() ??
            null,
          appeal: appealView(await appealFor(restriction._id)),
        };
      }
      const outcomeActions = new Map(
        (
          await models.ModerationAction.find(
            { _id: trusted({ $in: outcomes.map((o) => o.actionId) }) },
            '_id kind category part',
          ).lean<ActionLean[]>()
        ).map((a) => [a._id, a]),
      );
      return {
        state: !restriction
          ? ('ok' as const)
          : restriction.kind === 'ban'
            ? ('removal-pending' as const)
            : ('suspended' as const),
        action,
        notices: [
          ...(await Promise.all(
            notices.map(async (n) => ({
              id: n._id,
              kind: n.kind === 'warn' ? ('warning' as const) : ('removed' as const),
              category: n.category ?? 'other',
              part: n.part ?? null,
              createdAt: n.createdAt.toISOString(),
              appeal: appealView(await appealFor(n._id)),
            })),
          )),
          ...outcomes.map((o) => ({
            id: o._id,
            kind: 'appeal-outcome' as const,
            category: outcomeActions.get(o.actionId)?.category ?? 'other',
            part: outcomeActions.get(o.actionId)?.part ?? null,
            createdAt: (o.decidedAt ?? o.createdAt).toISOString(),
            appeal: { status: o.status, reply: o.reply ?? null },
          })),
        ],
      };
    },

    /** POST /moderation/me/notices/:id/seen: a warning, removal or appeal outcome dismissed; idempotent. */
    async seen(user: CurrentUser, id: string) {
      const now = clock.now();
      const a = await models.ModerationAction.updateOne(
        { _id: id, memberId: user.id, kind: trusted({ $in: ['warn', 'remove'] }), seenAt: null },
        { $set: { seenAt: now } },
      );
      if (a.matchedCount === 0) {
        await models.Appeal.updateOne(
          { _id: id, memberId: user.id, status: trusted({ $ne: 'open' }), seenAt: null },
          { $set: { seenAt: now } },
        );
      }
    },

    /** POST /moderation/appeals: one per action, ever; a person decides it. */
    async appeal(user: CurrentUser, input: { actionId: string; text: string }) {
      const text = input.text.trim();
      if (text.length < 1 || text.length > 1000)
        throw AppError.unprocessable('Write between 1 and 1000 characters.');
      if (!isAcceptableText(text)) {
        throw new AppError(
          422,
          ErrorCode.INVALID_TEXT,
          'Please remove links, handles, phone numbers or blocked words.',
        );
      }
      const action = await models.ModerationAction.findOne({
        _id: input.actionId,
        memberId: user.id,
      }).lean<ActionLean>();
      if (!action || action.kind === 'dismiss' || action.kind === 'restore') throw AppError.notFound();
      if ((action.kind === 'suspend' || action.kind === 'ban') && (action.endedAt || action.finalizedAt)) {
        throw new AppError(409, ErrorCode.APPEAL_CLOSED, 'This decision can no longer be appealed here.');
      }
      const now = clock.now();
      try {
        const [doc] = await models.Appeal.create([
          { actionId: action._id, memberId: user.id, text, via: 'app', expiresAt: expiresAt(now) },
        ]);
        logger.info({ appealId: doc?._id, actionId: action._id }, 'Appeal received');
        return { appealId: String(doc?._id), status: 'open' as const };
      } catch (error) {
        if (isDuplicateKey(error)) {
          throw new AppError(409, ErrorCode.APPEAL_EXISTS, 'You’ve already appealed this decision.');
        }
        throw error;
      }
    },

    // ---------------------------------------------------------------- moderator side (CLI only)

    /** `mod queue`: everything waiting on a person, in handling order. */
    async queue(): Promise<QueueItem[]> {
      const [reports, appeals, flags, photoCount, oldestPhoto, ageReviews] = await Promise.all([
        models.Report.find({ status: 'open' }, 'targetId reason createdAt').lean<ReportLean[]>(),
        models.Appeal.find({ status: 'open' }, '_id actionId via createdAt').lean<AppealLean[]>(),
        models.GhostingReview.find({}, '_id flaggedAt lapses').lean<
          { _id: string; flaggedAt: Date; lapses: number }[]
        >(),
        photos.countUnreviewed(),
        models.Photo.findOne(
          { deletedAt: null, status: trusted({ $ne: 'hidden' }), reviewedAt: null },
          'createdAt',
        )
          .sort({ createdAt: 1 })
          .lean<{ createdAt: Date }>(),
        // Plan 22: approved IDs whose date of birth didn't match the declared one.
        models.User.find({ 'ageAssurance.status': 'needs_review' }, '_id ageAssurance.decidedAt').lean<
          { _id: string; ageAssurance?: { decidedAt?: Date } }[]
        >(),
      ]);
      const byMember = new Map<string, ReportLean[]>();
      for (const r of reports) byMember.set(r.targetId, [...(byMember.get(r.targetId) ?? []), r]);
      const items: QueueItem[] = [];
      for (const [memberId, rows] of byMember) {
        const reasons = [...new Set(rows.map((r) => r.reason))];
        items.push({
          group: caseGroup(reasons),
          id: memberId,
          summary: `${rows.length} report${rows.length === 1 ? '' : 's'}: ${reasons.join(', ')}`,
          since: new Date(Math.min(...rows.map((r) => r.createdAt.getTime()))),
        });
      }
      for (const u of ageReviews) {
        items.push({
          group: 'age',
          id: u._id,
          summary: 'age check: the ID’s date of birth differs from the declared one (age-decide)',
          since: u.ageAssurance?.decidedAt ?? new Date(0),
        });
      }
      for (const a of appeals) {
        items.push({
          group: 'appeal',
          id: a._id,
          summary: `appeal (${a.via}) on action ${a.actionId}`,
          since: a.createdAt,
        });
      }
      for (const f of flags) {
        items.push({
          group: 'ghosting',
          id: f._id,
          summary: `ghosting review: ${f.lapses} lapses in 30 days`,
          since: f.flaggedAt,
        });
      }
      if (photoCount > 0 && oldestPhoto) {
        items.push({
          group: 'photos',
          id: '',
          summary: `${photoCount} photo(s) to review`,
          since: oldestPhoto.createdAt,
        });
      }
      return orderQueue(items);
    },

    /** `mod show <memberId>`: the case. No email, birth date, self-identification, "Show me" or billing. */
    async show(memberId: string) {
      const user = await models.User.findById(memberId, 'status createdAt').lean<{
        status: string;
        createdAt: Date;
      }>();
      if (!user) throw AppError.notFound('This member was not found.');
      const [profile, reports, actions, appeals, flag, photoRows] = await Promise.all([
        models.Profile.findById(memberId)
          .select(
            '+birthDate displayName areaLabel bio goals gender interests customInterests prompt visible',
          )
          .lean<{
            displayName: string;
            birthDate?: Date;
            areaLabel?: string;
            bio?: string;
            goals?: string[];
            gender?: string;
            interests?: string[];
            customInterests?: string[];
            prompt?: { questionId: string; answer: string } | null;
            visible: boolean;
          }>(),
        models.Report.find({ targetId: memberId }).sort({ createdAt: 1 }).lean<ReportLean[]>(),
        models.ModerationAction.find({ memberId }).sort({ createdAt: 1 }).lean<ActionLean[]>(),
        models.Appeal.find({ memberId }).sort({ createdAt: 1 }).lean<AppealLean[]>(),
        models.GhostingReview.findById(memberId).lean<{ lapses: number; flaggedAt: Date }>(),
        models.Photo.find({ ownerId: memberId }, '_id').lean<{ _id: string }[]>(),
      ]);
      const evidenceIds = reports.flatMap((r) => r.evidence?.photoIds ?? []);
      const links = await photos.moderationLinks([
        ...new Set([...photoRows.map((p) => p._id), ...evidenceIds]),
      ]);
      const now = clock.now();
      const age = profile?.birthDate
        ? Math.floor((now.getTime() - profile.birthDate.getTime()) / (365.2425 * DAY_MS))
        : null;
      return {
        member: {
          id: memberId,
          status: user.status,
          accountAgeDays: Math.floor((now.getTime() - user.createdAt.getTime()) / DAY_MS),
        },
        profile: profile
          ? {
              displayName: profile.displayName,
              age,
              area: profile.areaLabel ?? null,
              gender: profile.gender ?? null,
              goals: profile.goals ?? [],
              bio: profile.bio ?? '',
              prompt: profile.prompt ?? null,
              interests: profile.interests ?? [],
              customInterests: profile.customInterests ?? [],
              visible: profile.visible,
            }
          : null,
        photos: links,
        reports,
        actions,
        appeals,
        ghosting: flag ? { lapses: flag.lapses, flaggedAt: flag.flaggedAt } : null,
      };
    },

    async warn(memberId: string, input: { category: PolicyCategory; moderator: string; note?: string }) {
      await requireMember(memberId);
      return record(
        memberId,
        'warn',
        input.moderator,
        { category: input.category, note: input.note },
        {
          reports: 'actioned',
          ghosting: input.category === 'ghosting',
        },
      );
    },

    async remove(
      memberId: string,
      input: {
        part: RemovablePart;
        photoId?: string;
        category: PolicyCategory;
        moderator: string;
        note?: string;
      },
    ) {
      await requireMember(memberId);
      if (input.part === 'photo') {
        if (!input.photoId) throw AppError.badRequest('Name the photo with --photo <id>.');
        const owned = await models.Photo.exists({ _id: input.photoId, ownerId: memberId });
        if (!owned) throw AppError.notFound('That photo is not this member’s.');
        await photos.hide(input.photoId);
      } else if (input.part === 'bio') {
        await models.Profile.updateOne({ _id: memberId }, { $set: { bio: '' } });
      } else if (input.part === 'prompt') {
        await models.Profile.updateOne({ _id: memberId }, { $unset: { prompt: 1 } });
      } else {
        await models.Profile.updateOne({ _id: memberId }, { $set: { customInterests: [] } });
      }
      return record(
        memberId,
        'remove',
        input.moderator,
        { category: input.category, part: input.part, photoId: input.photoId, note: input.note },
        { reports: 'actioned', ghosting: false },
      );
    },

    async suspend(
      memberId: string,
      input: { days: number | null; category: PolicyCategory; moderator: string; note?: string },
    ) {
      await requireMember(memberId);
      if (input.days !== null && (!Number.isInteger(input.days) || input.days < 1 || input.days > 90)) {
        throw AppError.badRequest('--days must be a whole number from 1 to 90, or use --indefinite.');
      }
      const { previous, matchesEnded } = await restrict(memberId);
      const now = clock.now();
      const action = await record(
        memberId,
        'suspend',
        input.moderator,
        {
          category: input.category,
          note: input.note,
          ...(input.days !== null ? { endsAt: new Date(now.getTime() + input.days * DAY_MS) } : {}),
        },
        { reports: 'actioned', ghosting: input.category === 'ghosting' },
      );
      await endRestrictions(previous, now);
      return { action, matchesEnded };
    },

    async ban(
      memberId: string,
      input: { now: boolean; category: PolicyCategory; moderator: string; note?: string },
    ) {
      await requireMember(memberId);
      if (input.now && !bans.configured)
        throw new Error('MODERATION_HASH_SECRET is not set: bans cannot be finalised.');
      const { previous, matchesEnded } = await restrict(memberId);
      const now = clock.now();
      const action = await record(
        memberId,
        'ban',
        input.moderator,
        {
          category: input.category,
          note: input.note,
          banFinalizeAt: input.now ? now : new Date(now.getTime() + config.banAppealDays * DAY_MS),
        },
        { reports: 'actioned', ghosting: input.category === 'ghosting' },
      );
      await endRestrictions(previous, now);
      if (input.now) await finalize(action);
      return { action, matchesEnded, finalized: input.now };
    },

    /** Closes the member's open reports (or, with `ghosting`, their review flag) with no action. */
    async dismiss(memberId: string, input: { ghosting: boolean; moderator: string; note?: string }) {
      return record(
        memberId,
        'dismiss',
        input.moderator,
        { note: input.note },
        {
          reports: input.ghosting ? null : 'dismissed',
          ghosting: input.ghosting,
        },
      );
    },

    /** Lifts a suspension or a pending ban early. */
    async restore(memberId: string, input: { moderator: string; note?: string }) {
      const restriction = await activeRestriction(memberId);
      if (!restriction) throw AppError.notFound('This member has no suspension or pending ban.');
      const now = clock.now();
      await endRestrictions([restriction._id], now);
      await users.reinstate(memberId);
      return record(
        memberId,
        'restore',
        input.moderator,
        { note: input.note },
        { reports: null, ghosting: false },
      );
    },

    /** `mod appeal <id> --uphold|--overturn --reply`. */
    async decideAppeal(
      appealId: string,
      input: { outcome: 'upheld' | 'overturned'; reply: string; moderator: string },
    ) {
      const appeal = await models.Appeal.findOne({ _id: appealId, status: 'open' }).lean<AppealLean>();
      if (!appeal) throw AppError.notFound('No open appeal with that id.');
      const action = await models.ModerationAction.findById(appeal.actionId).lean<ActionLean>();
      if (!action) throw AppError.notFound('The appealed action no longer exists.');
      const now = clock.now();
      let restored: string | null = null;
      if (input.outcome === 'overturned') {
        if (action.kind === 'suspend' || action.kind === 'ban') {
          if (action.finalizedAt) {
            // The account is gone; removing the hashes lets the person sign up again.
            await models.BannedIdentity.deleteMany({ actionId: action._id });
            restored = 'ban hashes removed (the deleted account does not come back)';
          } else {
            await endRestrictions([action._id], now);
            await users.reinstate(action.memberId);
            restored = 'account reinstated';
          }
        } else if (action.kind === 'remove' && action.part === 'photo' && action.photoId) {
          restored = (await photos.restore(action.photoId))
            ? 'photo shown again'
            : 'photo could not be restored';
        } else if (action.kind === 'remove') {
          restored = 'text cannot be restored (the member can add it again)';
        } else {
          restored = 'warning withdrawn';
        }
      }
      await models.Appeal.updateOne(
        { _id: appealId, status: 'open' },
        {
          $set: {
            status: input.outcome,
            reply: input.reply.slice(0, 500),
            decidedAt: now,
            decidedBy: input.moderator,
          },
        },
      );
      logger.info({ appealId, actionId: action._id, outcome: input.outcome }, 'Appeal decided');
      await notifyMember(action.memberId, `appeal:${appealId}`);
      return { appealId, outcome: input.outcome, restored };
    },

    /** An appeal that arrived by email, logged by hand (works after a ban is finalised too). */
    async logEmailAppeal(input: { memberId: string; actionId: string; text: string }) {
      const action = await models.ModerationAction.findOne({
        _id: input.actionId,
        memberId: input.memberId,
      }).lean<ActionLean>();
      if (!action) throw AppError.notFound('No action with that id for this member.');
      const now = clock.now();
      try {
        const [doc] = await models.Appeal.create([
          {
            actionId: action._id,
            memberId: input.memberId,
            text: input.text.slice(0, 1000),
            via: 'email',
            expiresAt: expiresAt(now),
          },
        ]);
        return { appealId: String(doc?._id) };
      } catch (error) {
        if (isDuplicateKey(error))
          throw new AppError(409, ErrorCode.APPEAL_EXISTS, 'This action already has an appeal.');
        throw error;
      }
    },

    /** `mod lift-due`: timed suspensions past their end (the API also lifts them when the member returns). */
    async liftDue() {
      const due = await models.ModerationAction.find(
        { kind: 'suspend', endedAt: null, endsAt: trusted({ $lte: clock.now() }) },
        '_id memberId endsAt',
      ).lean<ActionLean[]>();
      for (const a of due) {
        await endRestrictions([a._id], a.endsAt ?? clock.now());
        await users.reinstate(a.memberId);
      }
      return { lifted: due.length };
    },

    /** `mod finalize-bans`: bans past their appeal window with no open appeal. */
    async finalizeBans() {
      const due = await models.ModerationAction.find({
        kind: 'ban',
        endedAt: null,
        finalizedAt: null,
        banFinalizeAt: trusted({ $lte: clock.now() }),
      }).lean<ActionLean[]>();
      let finalized = 0;
      let waiting = 0;
      for (const a of due) {
        if (await models.Appeal.exists({ actionId: a._id, status: 'open' })) {
          waiting += 1;
          continue;
        }
        if (await finalize(a)) finalized += 1;
      }
      return { finalized, waitingOnAppeal: waiting };
    },

    async photosToReview(limit: number) {
      return photos.moderationLinks(await photos.unreviewed(limit));
    },

    async markPhotosReviewed(photoIds: string[]) {
      return { reviewed: await photos.markReviewed(photoIds) };
    },
  };
}

export type ModerationService = ReturnType<typeof createModerationService>;
