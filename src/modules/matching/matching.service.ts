import { trusted } from 'mongoose';
import type { Models } from '../../database/models.js';
import { isDuplicateKey } from '../../jobs/outbox.js';
import { AppError, ErrorCode } from '../../lib/errors.js';
import type { Clock } from '../../lib/clock.js';
import type { Logger } from '../../lib/logger.js';
import {
  PROFILE_FIELDS,
  type ProfileLean,
  type ProfileView,
  type ProfilesService,
} from '../profiles/profiles.service.js';
import type { SubscriptionsService } from '../subscriptions/subscriptions.service.js';
import { capabilitiesFor } from '../usage/plans.js';
import { hashRequest, type UsageService } from '../usage/usage.service.js';
import type { PhotosService } from '../photos/photos.service.js';
import type { Gender, ShowMe } from '../profiles/profile.model.js';
import { audienceFor } from './audience.js';
import type { CurrentUser } from '../users/users.service.js';
import { canonicalPair } from './matching.model.js';
import type { MatchExpiry } from '../matches/match-expiry.js';

export type DecisionAction = 'like' | 'pass';
export interface DecisionResult {
  matched: boolean;
  matchId: string | null;
}

export const DISCOVERY_PAGE = { free: 10, expanded: 20 } as const;
const RECEIVED_PAGE = 50;

interface DecisionLean {
  _id: unknown;
  actorId: string;
  targetId: string;
  action: DecisionAction;
}

const unavailable = () => AppError.notFound('This profile is no longer available.');

/**
 * Discovery, likes/passes, mutual matches, likes received and undo. Every read and write excludes
 * blocks in both directions; the actor always comes from the verified session.
 */
export function createMatchingService(deps: {
  models: Models;
  profiles: ProfilesService;
  subscriptions: SubscriptionsService;
  usage: UsageService;
  logger: Logger;
  clock: Clock;
  photos: PhotosService;
  /** Plan 13: likes are refused when paused or when too many matches wait on the member. */
  expiry: Pick<MatchExpiry, 'assertCanLike'>;
  /** Plan 15: queues the new-match push (best effort: a failure never fails the like). */
  notify?: { newMatch(matchId: string): Promise<void> };
}) {
  const { models, profiles, subscriptions, usage, clock, photos, expiry } = deps;

  /** Everyone this member must not see: themself and blocks in either direction. */
  async function blockedIds(userId: string): Promise<string[]> {
    const rows = await models.Block.find(
      { $or: [{ blockerId: userId }, { blockedId: userId }] },
      'blockerId blockedId',
    ).lean<{ blockerId: string; blockedId: string }[]>();
    return rows.map((r) => (r.blockerId === userId ? r.blockedId : r.blockerId));
  }

  async function isBlockedEitherWay(a: string, b: string): Promise<boolean> {
    return (
      (await models.Block.exists({
        $or: [
          { blockerId: a, blockedId: b },
          { blockerId: b, blockedId: a },
        ],
      })) !== null
    );
  }

  /**
   * The viewer's audience as a Mongo filter (the two-way gender rule). A viewer without gender or
   * "Show me" (a profile from before plan 10) gets 409 PROFILE_INCOMPLETE.
   */
  async function audienceFilter(user: CurrentUser): Promise<Record<string, unknown>> {
    const me = await models.Profile.findById(user.id, 'gender showMe').lean<{
      gender?: Gender | null;
      showMe?: ShowMe | null;
    }>();
    if (!me?.gender || !me.showMe) {
      throw new AppError(
        409,
        ErrorCode.PROFILE_INCOMPLETE,
        'Add your gender and who you’d like to see to your profile first.',
      );
    }
    const { genders, showMes } = audienceFor({ gender: me.gender, showMe: me.showMe });
    return { gender: trusted({ $in: genders }), showMe: trusted({ $in: showMes }) };
  }

  async function showableProfile(
    targetId: string,
    audience: Record<string, unknown>,
  ): Promise<ProfileLean | null> {
    return models.Profile.findOne(
      { _id: targetId, ...profiles.showableFilter(), ...audience },
      PROFILE_FIELDS,
    ).lean<ProfileLean>();
  }

  /** Free members get the smaller queue; an unknown premium state never blocks discovery. */
  async function capabilities(user: CurrentUser) {
    try {
      return capabilitiesFor((await subscriptions.getEntitlement(user)).plan);
    } catch {
      return capabilitiesFor('free');
    }
  }

  async function matchFor(a: string, b: string): Promise<string | null> {
    const match = await models.Match.findOne({ ...canonicalPair(a, b), endedAt: null }, '_id').lean<{
      _id: string;
    }>();
    return match?._id ?? null;
  }

  /** Creates the pair's match once; concurrent callers converge on the same row via the unique index. */
  async function ensureMatch(a: string, b: string): Promise<string> {
    const pair = canonicalPair(a, b);
    try {
      const doc = await models.Match.findOneAndUpdate(
        pair,
        { $setOnInsert: { ...pair, lastActivityAt: clock.now() } },
        { upsert: true, returnDocument: 'after' },
      ).lean<{
        _id: string;
      } | null>();
      if (!doc) throw new Error('match upsert returned nothing');
      // Idempotent per match (outbox key), so a retried like never pushes twice.
      await deps.notify?.newMatch(doc._id).catch((error: unknown) => {
        deps.logger.warn({ err: error, matchId: doc._id }, 'Could not queue the new-match push');
      });
      return doc._id;
    } catch (error) {
      if (!isDuplicateKey(error)) throw error;
      const winner = await models.Match.findOne(pair, '_id').lean<{ _id: string }>();
      if (!winner) throw error;
      return winner._id;
    }
  }

  return {
    /** GET /discovery */
    async discover(user: CurrentUser, input: { cursor?: string; limit?: number }) {
      const audience = await audienceFilter(user);
      const caps = await capabilities(user);
      const max = caps.expandedCuratedQueue ? DISCOVERY_PAGE.expanded : DISCOVERY_PAGE.free;
      const limit = Math.min(input.limit ?? max, max);
      const decided = await models.Decision.find({ actorId: user.id }, 'targetId').lean<
        { targetId: string }[]
      >();
      const excluded = [user.id, ...decided.map((d) => d.targetId), ...(await blockedIds(user.id))];
      const idFilter: Record<string, unknown> = { $nin: excluded };
      if (input.cursor) idFilter.$gt = input.cursor;
      const rows = await models.Profile.find(
        { ...profiles.showableFilter(), ...audience, _id: trusted(idFilter) },
        PROFILE_FIELDS,
      )
        .sort({ _id: 1 })
        .limit(limit + 1)
        .lean<ProfileLean[]>();
      const page = rows.slice(0, limit);
      return {
        items: await photos.decorate(
          page.map((p) => profiles.view(p)),
          user.id,
        ),
        nextCursor: rows.length > limit ? (page.at(-1)?._id ?? null) : null,
      };
    },

    /** POST /likes. Likes use the daily quota (reserved, then committed); passes are never metered. */
    async decide(
      user: CurrentUser,
      input: { targetId: string; action: DecisionAction; idempotencyKey: string },
    ): Promise<DecisionResult> {
      const { targetId, action } = input;
      if (targetId === user.id) throw AppError.unprocessable('You cannot like or pass on yourself.');
      const audience = await audienceFilter(user);
      if (!(await showableProfile(targetId, audience)) || (await isBlockedEitherWay(user.id, targetId)))
        throw unavailable();

      const existing = await models.Decision.findOne({ actorId: user.id, targetId }).lean<DecisionLean>();
      if (existing) {
        if (existing.action !== action) throw AppError.conflict('You have already decided on this profile.');
        const matchId = action === 'like' ? await matchFor(user.id, targetId) : null;
        return { matched: matchId !== null, matchId };
      }

      if (action === 'pass') {
        try {
          await models.Decision.create([{ actorId: user.id, targetId, action }]);
        } catch (error) {
          if (!isDuplicateKey(error)) throw error;
        }
        return { matched: false, matchId: null };
      }

      // Before the quota, so a refused like never uses one.
      await expiry.assertCanLike(user.id);
      const reserved = await usage.reserve({
        user,
        feature: 'likes',
        idempotencyKey: input.idempotencyKey,
        requestHash: hashRequest({ feature: 'likes', targetId }),
      });
      if (reserved.kind === 'replay') return reserved.result as DecisionResult;

      try {
        try {
          await models.Decision.create([{ actorId: user.id, targetId, action: 'like' }]);
        } catch (error) {
          if (!isDuplicateKey(error)) throw error;
          // A concurrent request already liked: don't charge twice.
          await usage.release(reserved.reservation);
          const matchId = await matchFor(user.id, targetId);
          return { matched: matchId !== null, matchId };
        }
        // Our like is saved before we look for theirs, so of two simultaneous likes at least one sees the other.
        const reciprocal = await models.Decision.exists({
          actorId: targetId,
          targetId: user.id,
          action: 'like',
        });
        const result: DecisionResult = reciprocal
          ? { matched: true, matchId: await ensureMatch(user.id, targetId) }
          : { matched: false, matchId: null };
        await usage.commit(reserved.reservation, { result });
        return result;
      } catch (error) {
        await usage.release(reserved.reservation).catch(() => undefined);
        throw error;
      }
    },

    /** GET /likes/received: everyone sees the count; the list is a Plus convenience. */
    async received(user: CurrentUser) {
      const audience = await audienceFilter(user);
      const caps = await capabilities(user);
      const likers = await models.Decision.find({ targetId: user.id, action: 'like' }, 'actorId').lean<
        { actorId: string }[]
      >();
      const decided = await models.Decision.find({ actorId: user.id }, 'targetId').lean<
        { targetId: string }[]
      >();
      const hidden = new Set([...decided.map((d) => d.targetId), ...(await blockedIds(user.id))]);
      const candidateIds = likers.map((l) => l.actorId).filter((id) => !hidden.has(id));
      const showable = await models.Profile.find(
        { ...profiles.showableFilter(), ...audience, _id: trusted({ $in: candidateIds }) },
        PROFILE_FIELDS,
      )
        .sort({ _id: 1 })
        .lean<ProfileLean[]>();
      return {
        count: showable.length,
        profiles: caps.incomingLikesList
          ? await photos.decorate(
              showable.slice(0, RECEIVED_PAGE).map((p) => profiles.view(p)),
              user.id,
            )
          : null,
      };
    },

    /** POST /likes/undo: brings back the member's most recent decision if it was a pass. Plus only. */
    async undo(user: CurrentUser, input: { idempotencyKey: string }) {
      const audience = await audienceFilter(user);
      const last = await models.Decision.findOne({ actorId: user.id })
        .sort({ createdAt: -1, _id: -1 })
        .lean<DecisionLean>();
      const reserved = await usage.reserve({
        user,
        feature: 'undo',
        idempotencyKey: input.idempotencyKey,
        // The decision being undone: a retry for the same pass replays; a later pass is a new request.
        requestHash: hashRequest({
          feature: 'undo',
          target: last?.targetId ?? null,
          action: last?.action ?? null,
        }),
      });
      if (reserved.kind === 'replay') return reserved.result as { profile: ProfileView };
      try {
        const profile = last?.action === 'pass' ? await showableProfile(last.targetId, audience) : null;
        if (!last || !profile || (await isBlockedEitherWay(user.id, last.targetId))) {
          throw new AppError(422, ErrorCode.NOTHING_TO_UNDO, 'There is no pass to bring back.');
        }
        await models.Decision.deleteOne({ _id: last._id, action: 'pass' });
        const [view] = await photos.decorate([profiles.view(profile)], user.id);
        const result = { profile: view ?? profiles.view(profile) };
        await usage.commit(reserved.reservation, { result });
        return result;
      } catch (error) {
        await usage.release(reserved.reservation).catch(() => undefined);
        throw error;
      }
    },
  };
}

export type MatchingService = ReturnType<typeof createMatchingService>;
