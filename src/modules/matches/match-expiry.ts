import { trusted } from 'mongoose';
import type { MatchRules } from '../../config/index.js';
import type { Models } from '../../database/models.js';
import type { Clock } from '../../lib/clock.js';
import { AppError, ErrorCode } from '../../lib/errors.js';
import type { Logger } from '../../lib/logger.js';

/**
 * Match expiry, the unanswered-match cap and the repeated-ghosting ladder (plan 13).
 *
 * - A match with no messages ends `firstMessageMs` after it was made; with messages, `inactiveMs`
 *   after the last one from either member. It ends for both, like unmatch (`endedReason: 'expired'`).
 * - When it ends, a lapse is recorded for whoever held the turn: the member who didn't send the last
 *   message, or both members when nobody wrote.
 * - There is no scheduler: expiry runs whenever a member's matches are read or written, and
 *   `npm run matches:expire` sweeps everything. Deadlines, not sweep times, decide the outcome.
 * - Grace at rollout: no match ends before `expiryStartsAt` plus its window. The server records that
 *   moment itself the first time it starts with this code (`start()`, setting `match-expiry-start`),
 *   so nobody sets it by hand; `MATCH_EXPIRY_STARTS_AT` overrides it when set.
 */

export type Turn = 'mine' | 'theirs' | 'either';
export type LapseKind = 'no-first-message' | 'no-reply';

export interface ExpiringMatch {
  _id: string;
  userA: string;
  userB: string;
  createdAt: Date;
  /** Set from the service clock when the match is made, then moved by each message. */
  lastActivityAt?: Date;
  lastMessage?: { senderId: string; sentAt: Date } | null;
}

/** When the match ends unless someone writes. */
export function deadlineOf(
  m: ExpiringMatch,
  rules: Pick<MatchRules, 'firstMessageMs' | 'inactiveMs' | 'expiryStartsAt'>,
): Date {
  const base = m.lastMessage ? m.lastMessage.sentAt : (m.lastActivityAt ?? m.createdAt);
  const start = rules.expiryStartsAt && rules.expiryStartsAt > base ? rules.expiryStartsAt : base;
  return new Date(start.getTime() + (m.lastMessage ? rules.inactiveMs : rules.firstMessageMs));
}

/** Whose move it is, from `me`'s side. */
export function turnOf(m: Pick<ExpiringMatch, 'lastMessage'>, me: string): Turn {
  if (!m.lastMessage) return 'either';
  return m.lastMessage.senderId === me ? 'theirs' : 'mine';
}

/** Who gets a lapse when this match expires (owner's decision: both when nobody wrote). */
export function lapsesFor(m: ExpiringMatch): { memberId: string; kind: LapseKind }[] {
  if (!m.lastMessage) {
    return [
      { memberId: m.userA, kind: 'no-first-message' },
      { memberId: m.userB, kind: 'no-first-message' },
    ];
  }
  const holder = m.lastMessage.senderId === m.userA ? m.userB : m.userA;
  return [{ memberId: holder, kind: 'no-reply' }];
}

/** 0 none, 1 warning, 2 lower cap, 3 likes paused a day, 4 likes paused a week, 5 flagged for review. */
export type LadderLevel = 0 | 1 | 2 | 3 | 4 | 5;

export interface LadderState {
  level: LadderLevel;
  cap: number;
  likesPausedUntil: Date | null;
  /** The next level, if any: how many lapses reach it. */
  next: { level: LadderLevel; lapses: number } | null;
}

const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * The ladder for `count` lapses in the window. A pause runs from the latest lapse, so every lapse
 * while at level 3+ starts the pause again; nothing here ever limits chat or existing matches.
 */
export function ladderFor(
  count: number,
  latestLapseAt: Date | null,
  rules: Pick<MatchRules, 'cap' | 'reducedCap' | 'ladder'>,
  now: Date,
): LadderState {
  const { warnAt, reducedCapAt, pauseDayAt, pauseWeekAt, reviewAt } = rules.ladder;
  const thresholds: [LadderLevel, number][] = [
    [1, warnAt],
    [2, reducedCapAt],
    [3, pauseDayAt],
    [4, pauseWeekAt],
    [5, reviewAt],
  ];
  let level: LadderLevel = 0;
  for (const [l, at] of thresholds) if (count >= at) level = l;
  const pauseMs = level >= 4 ? 7 * DAY_MS : level >= 3 ? DAY_MS : 0;
  const until = pauseMs && latestLapseAt ? new Date(latestLapseAt.getTime() + pauseMs) : null;
  const nextEntry = thresholds.find(([, at]) => count < at);
  return {
    level,
    cap: level >= 2 ? rules.reducedCap : rules.cap,
    likesPausedUntil: until && until > now ? until : null,
    next: nextEntry ? { level: nextEntry[0], lapses: nextEntry[1] } : null,
  };
}

export const EXPIRY_START_SETTING = 'match-expiry-start';

const memberOf = (id: string) => ({ $or: [{ userA: id }, { userB: id }] });
const FIELDS = '_id userA userB createdAt lastActivityAt lastMessage';

export function createMatchExpiry(deps: {
  models: Models;
  clock: Clock;
  rules: MatchRules;
  logger: Logger;
  /** Ids among `ids` whose profiles other members can see (a hidden profile can't be answered). */
  visibleIds: (ids: string[]) => Promise<Set<string>>;
}) {
  const { models, clock, logger, visibleIds } = deps;
  // `expiryStartsAt` stays the env override until `start()` fills it from the database.
  const rules: MatchRules = { ...deps.rules };
  const shortest = Math.min(rules.firstMessageMs, rules.inactiveMs);

  /**
   * Run once at startup, after the database connects. Records the rollout moment the first time
   * (an upsert, so concurrent instances agree on the first write) and uses it from then on.
   * Without it (tests), there is no rollout grace.
   */
  async function start(): Promise<Date> {
    if (rules.expiryStartsAt) return rules.expiryStartsAt;
    const setting = await models.AppSetting.findOneAndUpdate(
      { _id: EXPIRY_START_SETTING },
      { $setOnInsert: { at: clock.now() } },
      { upsert: true, returnDocument: 'after' },
    ).lean<{ at: Date }>();
    const { at } = setting;
    rules.expiryStartsAt = at;
    logger.info({ expiryStartsAt: at.toISOString() }, 'Match expiry grace starts here');
    return at;
  }

  /**
   * Ends one match if its deadline has passed. Atomic: the update only matches while the match is
   * still active and unchanged since it was read, so a message that lands first keeps it alive and
   * two sweeps end it once. Returns whether this call ended it.
   */
  async function endIfDue(m: ExpiringMatch, now = clock.now()): Promise<boolean> {
    const deadline = deadlineOf(m, rules);
    if (deadline > now) return false;
    const unchanged = m.lastMessage
      ? { 'lastMessage.sentAt': m.lastMessage.sentAt }
      : { lastMessage: trusted({ $exists: false }) };
    const ended = await models.Match.updateOne(
      { _id: m._id, endedAt: null, ...unchanged },
      { $set: { endedAt: now, endedReason: 'expired' } },
    );
    if (ended.modifiedCount !== 1) return false;
    await Promise.all([
      models.IcebreakerResponse.deleteMany({ matchId: m._id }),
      models.Message.deleteMany({ matchId: m._id }),
    ]);
    const lapses = lapsesFor(m);
    await models.MatchLapse.insertMany(lapses.map((l) => ({ ...l, at: deadline })));
    for (const { memberId } of lapses) await flagIfDue(memberId, now);
    return true;
  }

  async function lapseStats(memberId: string, now = clock.now()) {
    const since = new Date(now.getTime() - rules.lapseWindowMs);
    const [count, latest] = await Promise.all([
      models.MatchLapse.countDocuments({ memberId, at: trusted({ $gt: since }) }),
      models.MatchLapse.findOne({ memberId, at: trusted({ $gt: since }) }, 'at')
        .sort({ at: -1 })
        .lean<{ at: Date }>(),
    ]);
    return { count, latestAt: latest?.at ?? null };
  }

  /** Records the review flag at the top of the ladder; a person decides what happens next. */
  async function flagIfDue(memberId: string, now: Date) {
    const { count, latestAt } = await lapseStats(memberId, now);
    if (count < rules.ladder.reviewAt || !latestAt) return;
    await models.GhostingReview.updateOne(
      { _id: memberId },
      { $setOnInsert: { flaggedAt: now }, $set: { lapses: count, lastLapseAt: latestAt } },
      { upsert: true },
    );
    logger.info({ lapses: count }, 'Member reached the ghosting review level');
  }

  /** Ends every match of `memberId` that is past its deadline. Cheap: only matches quiet for long enough are read. */
  async function expireDue(memberId: string) {
    const now = clock.now();
    const quietSince = new Date(now.getTime() - shortest);
    const candidates = await models.Match.find(
      { endedAt: null, ...memberOf(memberId), lastActivityAt: trusted({ $lte: quietSince }) },
      FIELDS,
    )
      .limit(500)
      .lean<ExpiringMatch[]>();
    for (const m of candidates) await endIfDue(m, now);
  }

  /** Active matches waiting on `memberId` (their turn, or nobody has written), with a visible partner. */
  async function waitingOn(memberId: string) {
    const rows = await models.Match.find(
      {
        endedAt: null,
        ...memberOf(memberId),
        $and: [
          {
            $or: [
              { lastMessage: trusted({ $exists: false }) },
              { 'lastMessage.senderId': trusted({ $ne: memberId }) },
            ],
          },
        ],
      },
      'userA userB',
    )
      .limit(500)
      .lean<{ userA: string; userB: string }[]>();
    if (rows.length === 0) return 0;
    const others = rows.map((r) => (r.userA === memberId ? r.userB : r.userA));
    const visible = await visibleIds(others);
    return others.filter((id) => visible.has(id)).length;
  }

  /** The member's own view: `GET /matches/habits`. */
  async function habits(memberId: string) {
    await expireDue(memberId);
    const now = clock.now();
    const [{ count, latestAt }, waiting] = await Promise.all([
      lapseStats(memberId, now),
      waitingOn(memberId),
    ]);
    const state = ladderFor(count, latestAt, rules, now);
    return {
      waiting,
      cap: state.cap,
      lapses30d: count,
      level: state.level,
      likesPausedUntil: state.likesPausedUntil?.toISOString() ?? null,
      next: state.next,
      firstMessageHours: rules.firstMessageMs / 3_600_000,
      inactiveHours: rules.inactiveMs / 3_600_000,
    };
  }

  /** Refuses a like when likes are paused or too many matches wait on the member. Passes never call this. */
  async function assertCanLike(memberId: string) {
    await expireDue(memberId);
    const now = clock.now();
    const { count, latestAt } = await lapseStats(memberId, now);
    const state = ladderFor(count, latestAt, rules, now);
    if (state.likesPausedUntil) {
      const retryAfter = Math.max(1, Math.ceil((state.likesPausedUntil.getTime() - now.getTime()) / 1000));
      throw new AppError(
        429,
        ErrorCode.LIKES_PAUSED,
        'Likes are paused because several matches ended while it was your turn.',
        { retryAfter, details: { until: state.likesPausedUntil.toISOString(), lapses: count } },
      );
    }
    const waiting = await waitingOn(memberId);
    if (waiting >= state.cap) {
      throw new AppError(
        409,
        ErrorCode.REPLY_FIRST,
        'Reply to or close the matches waiting on you before liking someone new.',
        { details: { waiting, cap: state.cap } },
      );
    }
  }

  /** `npm run matches:expire`: every active match past its deadline. */
  async function expireAll() {
    const now = clock.now();
    const quietSince = new Date(now.getTime() - shortest);
    let ended = 0;
    const cursor = models.Match.find({ endedAt: null, lastActivityAt: trusted({ $lte: quietSince }) }, FIELDS)
      .lean<ExpiringMatch[]>()
      .cursor();
    for await (const m of cursor) if (await endIfDue(m, now)) ended += 1;
    return { ended };
  }

  return {
    start,
    deadlineOf: (m: ExpiringMatch) => deadlineOf(m, rules),
    endIfDue,
    expireDue,
    waitingOn,
    habits,
    assertCanLike,
    expireAll,
  };
}

export type MatchExpiry = ReturnType<typeof createMatchExpiry>;
