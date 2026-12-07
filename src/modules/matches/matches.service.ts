import { trusted, Types } from 'mongoose';
import type { Models } from '../../database/models.js';
import { isDuplicateKey } from '../../jobs/outbox.js';
import type { Clock } from '../../lib/clock.js';
import { AppError, ErrorCode } from '../../lib/errors.js';
import {
  PROFILE_FIELDS,
  type ProfileLean,
  type ProfileView,
  type ProfilesService,
} from '../profiles/profiles.service.js';
import { isAcceptableChatText, isAcceptableText } from '../profiles/text-guards.js';
import type { PhotosService } from '../photos/photos.service.js';
import type { CurrentUser } from '../users/users.service.js';
import { ICEBREAKER_ANSWER_MAX, ICEBREAKER_BY_ID, promptIdFor } from './icebreaker-prompts.js';
import { MESSAGE_MAX } from './message.model.js';
import { turnOf, type MatchExpiry, type Turn } from './match-expiry.js';

export const MATCHES_PAGE = 30;
export const MESSAGES_PAGE = 50;
/** Messages one member may send in a row before the other replies (stops floods and pressure). */
export const MESSAGES_IN_A_ROW = 10;
const PREVIEW_MAX = 120;

export interface MessageView {
  id: string;
  from: 'me' | 'them';
  body: string;
  sentAt: string;
  /** Only on your own messages: the id your app chose, so it can match an optimistic bubble. */
  clientId?: string;
}
export interface LastMessageView {
  body: string;
  fromMe: boolean;
  sentAt: string;
}

export type IcebreakerStatus = 'your_turn' | 'waiting' | 'revealed';

/** How long Close kindly's notice stays in the other member's list. */
export const CLOSED_NOTICE_MS = 24 * 60 * 60 * 1000;

export interface IcebreakerView {
  promptId: string;
  question: string;
  myAnswer: string | null;
  theyAnswered: boolean;
  /** Only when both have answered. */
  theirAnswer: string | null;
}

interface MatchLean {
  _id: string;
  userA: string;
  userB: string;
  createdAt: Date;
  endedAt?: Date | null;
  icebreakerPromptId?: string;
  lastActivityAt?: Date;
  lastMessage?: { senderId: string; body: string; sentAt: Date };
  readAt?: Record<string, Date>;
}
interface MessageLean {
  _id: Types.ObjectId;
  matchId: string;
  senderId: string;
  body: string;
  clientId: string;
  createdAt: Date;
}
interface ResponseLean {
  matchId: string;
  memberId: string;
  answer: string;
}

/** `.lean()` returns a Map field as a plain object; accept either. */
function normaliseReadAt<T extends { readAt?: Map<string, Date> | Record<string, Date> }>(
  m: T,
): T & MatchLean {
  const readAt = m.readAt instanceof Map ? Object.fromEntries(m.readAt) : m.readAt;
  return { ...m, readAt } as T & MatchLean;
}

const gone = () => AppError.notFound('This match is no longer available.');
const other = (m: MatchLean, me: string) => (m.userA === me ? m.userB : m.userA);
const memberOf = (userId: string) => ({ $or: [{ userA: userId }, { userB: userId }] });

const activityOf = (m: MatchLean) => m.lastActivityAt ?? m.createdAt;

/** Cursor: `<lastActivityAt ms>-<match id>`, most recent activity first. */
function encodeCursor(m: MatchLean) {
  return `${activityOf(m).getTime()}-${m._id}`;
}
function decodeCursor(cursor: string): { at: Date; id: string } | null {
  const dash = cursor.indexOf('-');
  const ms = Number(cursor.slice(0, dash));
  if (dash < 1 || !Number.isFinite(ms)) return null;
  return { at: new Date(ms), id: cursor.slice(dash + 1) };
}

/** Message cursor: `<createdAt ms>-<ObjectId hex>`. */
const encodeMessageCursor = (m: MessageLean) => `${m.createdAt.getTime()}-${m._id.toHexString()}`;
function decodeMessageCursor(cursor: string): { at: Date; id: Types.ObjectId } | null {
  const parsed = decodeCursor(cursor);
  if (!parsed || !Types.ObjectId.isValid(parsed.id) || parsed.id.length !== 24) return null;
  return { at: parsed.at, id: new Types.ObjectId(parsed.id) };
}

/** Unread for `me`: the latest message is from the other member and newer than when `me` last read. */
function isUnread(m: MatchLean, me: string) {
  if (!m.lastMessage || m.lastMessage.senderId === me) return false;
  const read = m.readAt?.[me];
  return !read || read.getTime() < m.lastMessage.sentAt.getTime();
}

const lastMessageView = (m: MatchLean, me: string): LastMessageView | null =>
  m.lastMessage
    ? {
        body: m.lastMessage.body,
        fromMe: m.lastMessage.senderId === me,
        sentAt: m.lastMessage.sentAt.toISOString(),
      }
    : null;

const messageView = (m: MessageLean, me: string): MessageView => ({
  id: m._id.toHexString(),
  from: m.senderId === me ? 'me' : 'them',
  body: m.body,
  sentAt: m.createdAt.toISOString(),
  ...(m.senderId === me ? { clientId: m.clientId } : {}),
});

const preview = (body: string) => {
  const flat = body.replace(/\s+/g, ' ');
  return flat.length > PREVIEW_MAX ? `${flat.slice(0, PREVIEW_MAX - 1)}…` : flat;
};

/**
 * The matches list, one match, Break the Ice and unmatch. The actor always comes from the verified
 * session; a match the actor isn't in, an ended match and a blocked pair all look the same: 404.
 */
export function createMatchesService(deps: {
  models: Models;
  profiles: ProfilesService;
  clock: Clock;
  photos: PhotosService;
  expiry: MatchExpiry;
  /** Plan 15: queues the new-message push (best effort: a failure never fails the send). */
  notify?: { newMessage(matchId: string, senderId: string): Promise<void> };
}) {
  const { models, profiles, clock, photos, expiry } = deps;

  /** Plan 13: when the match ends unless someone writes, and whose move it is. */
  const timing = (m: MatchLean, me: string): { expiresAt: string; turn: Turn } => ({
    expiresAt: expiry.deadlineOf(m).toISOString(),
    turn: turnOf(m, me),
  });

  async function isBlockedEitherWay(a: string, b: string) {
    return (
      (await models.Block.exists({
        $or: [
          { blockerId: a, blockedId: b },
          { blockerId: b, blockedId: a },
        ],
      })) !== null
    );
  }

  /** The match's question id, saved on first use so it never shifts. */
  async function promptOf(m: MatchLean): Promise<string> {
    if (m.icebreakerPromptId) return m.icebreakerPromptId;
    const promptId = promptIdFor(m._id);
    await models.Match.updateOne(
      { _id: m._id, icebreakerPromptId: trusted({ $exists: false }) },
      { $set: { icebreakerPromptId: promptId } },
    );
    return promptId;
  }

  function icebreakerFor(promptId: string, me: string, them: string, rows: ResponseLean[]): IcebreakerView {
    const mine = rows.find((r) => r.memberId === me) ?? null;
    const theirs = rows.find((r) => r.memberId === them) ?? null;
    return {
      promptId,
      question: ICEBREAKER_BY_ID.get(promptId) ?? '',
      myAnswer: mine?.answer ?? null,
      theyAnswered: theirs !== null,
      theirAnswer: mine && theirs ? theirs.answer : null,
    };
  }

  /** The active match and the other member's showable profile, or 404. */
  async function load(user: CurrentUser, matchId: string) {
    const match = await models.Match.findOne({
      _id: matchId,
      endedAt: null,
      ...memberOf(user.id),
    })
      .lean<MatchLean & { readAt?: Map<string, Date> | Record<string, Date> }>()
      .then((m) => (m ? normaliseReadAt(m) : null));
    if (!match) throw gone();
    // Past its deadline: it ends now, for both (plan 13), and looks like any other ended match.
    if (await expiry.endIfDue(match)) throw gone();
    const otherId = other(match, user.id);
    const profile = await models.Profile.findOne(
      { _id: otherId, ...profiles.showableFilter() },
      PROFILE_FIELDS,
    ).lean<ProfileLean>();
    if (!profile || (await isBlockedEitherWay(user.id, otherId))) throw gone();
    return { match, otherId, profile };
  }

  async function detail(user: CurrentUser, match: MatchLean, otherId: string, profile: ProfileLean) {
    const rows = await models.IcebreakerResponse.find({ matchId: match._id }, 'matchId memberId answer').lean<
      ResponseLean[]
    >();
    return {
      matchId: match._id,
      matchedAt: match.createdAt.toISOString(),
      ...timing(match, user.id),
      profile: (await photos.decorate([profiles.view(profile)], user.id))[0] ?? profiles.view(profile),
      icebreaker: icebreakerFor(await promptOf(match), user.id, otherId, rows),
    };
  }

  /** Unmatch and Close kindly: end it for both, quietly and for good; idempotent. */
  async function endByMember(user: CurrentUser, matchId: string, reason: 'unmatched' | 'closed') {
    const match = await models.Match.findOne(
      { _id: matchId, ...memberOf(user.id) },
      '_id userA userB endedAt',
    ).lean<{ _id: string; userA: string; userB: string; endedAt?: Date | null }>();
    if (!match) throw gone();
    if (!match.endedAt) {
      const now = clock.now();
      const notice =
        reason === 'closed'
          ? {
              closedNotice: {
                to: other(match as MatchLean, user.id),
                until: new Date(now.getTime() + CLOSED_NOTICE_MS),
              },
            }
          : {};
      await models.Match.updateOne(
        { _id: matchId, endedAt: null },
        { $set: { endedAt: now, endedReason: reason, ...notice } },
      );
    }
    await Promise.all([
      models.IcebreakerResponse.deleteMany({ matchId }),
      models.Message.deleteMany({ matchId }),
    ]);
  }

  return {
    /** GET /matches: active matches, newest first; hidden profiles and blocked pairs are skipped. */
    async list(user: CurrentUser, input: { cursor?: string }) {
      const after = input.cursor ? decodeCursor(input.cursor) : null;
      if (input.cursor && !after) throw AppError.badRequest('The cursor is invalid.');
      const items: {
        matchId: string;
        matchedAt: string;
        profile: ProfileView;
        icebreaker: { status: IcebreakerStatus };
        lastMessage: LastMessageView | null;
        unread: boolean;
        expiresAt: string;
        turn: Turn;
      }[] = [];
      await expiry.expireDue(user.id);
      let position = after;
      let last: MatchLean | undefined;
      let more = true;
      // Skipped rows (a hidden profile) are rare, so a few batches always fill a page.
      for (let round = 0; round < 5 && items.length < MATCHES_PAGE && more; round++) {
        const filter: Record<string, unknown> = { endedAt: null, ...memberOf(user.id) };
        if (position) {
          filter.$and = [
            {
              $or: [
                { lastActivityAt: trusted({ $lt: position.at }) },
                { lastActivityAt: position.at, _id: trusted({ $lt: position.id }) },
              ],
            },
          ];
        }
        const batch = await models.Match.find(filter)
          .sort({ lastActivityAt: -1, _id: -1 })
          .limit(MATCHES_PAGE + 1)
          .lean<MatchLean[]>()
          .then((rows) => rows.map(normaliseReadAt));
        more = batch.length > MATCHES_PAGE;
        const page = batch.slice(0, MATCHES_PAGE);
        if (page.length === 0) break;
        const otherIds = page.map((m) => other(m, user.id));
        const [shown, blocks, responses] = await Promise.all([
          models.Profile.find(
            { ...profiles.showableFilter(), _id: trusted({ $in: otherIds }) },
            PROFILE_FIELDS,
          ).lean<ProfileLean[]>(),
          models.Block.find(
            {
              $or: [
                { blockerId: user.id, blockedId: trusted({ $in: otherIds }) },
                { blockedId: user.id, blockerId: trusted({ $in: otherIds }) },
              ],
            },
            'blockerId blockedId',
          ).lean<{ blockerId: string; blockedId: string }[]>(),
          models.IcebreakerResponse.find(
            { matchId: trusted({ $in: page.map((m) => m._id) }) },
            'matchId memberId answer',
          ).lean<ResponseLean[]>(),
        ]);
        const byId = new Map(shown.map((p) => [p._id, p]));
        const blocked = new Set(blocks.map((b) => (b.blockerId === user.id ? b.blockedId : b.blockerId)));
        for (const m of page) {
          if (items.length === MATCHES_PAGE) {
            more = true;
            break;
          }
          last = m;
          const otherId = other(m, user.id);
          const profile = byId.get(otherId);
          if (!profile || blocked.has(otherId)) continue;
          const mine = responses.some((r) => r.matchId === m._id && r.memberId === user.id);
          const theirs = responses.some((r) => r.matchId === m._id && r.memberId === otherId);
          items.push({
            matchId: m._id,
            matchedAt: m.createdAt.toISOString(),
            profile: profiles.view(profile),
            icebreaker: { status: mine && theirs ? 'revealed' : mine ? 'waiting' : 'your_turn' },
            lastMessage: lastMessageView(m, user.id),
            unread: isUnread(m, user.id),
            ...timing(m, user.id),
          });
        }
        if (last) position = { at: activityOf(last), id: last._id };
      }
      const views = await photos.decorate(
        items.map((i) => i.profile),
        user.id,
      );
      // Close kindly notices (no name, photo or reply), on the first page only.
      const closed = input.cursor
        ? []
        : await models.Match.find(
            { 'closedNotice.to': user.id, 'closedNotice.until': trusted({ $gt: clock.now() }) },
            '_id endedAt',
          )
            .sort({ endedAt: -1 })
            .limit(10)
            .lean<{ _id: string; endedAt: Date }[]>();
      return {
        items: items.map((i, index) => ({ ...i, profile: views[index] ?? i.profile })),
        nextCursor: more && last ? encodeCursor(last) : null,
        closedNotices: closed.map((c) => ({ id: c._id, closedAt: c.endedAt.toISOString() })),
      };
    },

    /** GET /matches/:matchId */
    async get(user: CurrentUser, matchId: string) {
      const { match, otherId, profile } = await load(user, matchId);
      return detail(user, match, otherId, profile);
    },

    /**
     * PUT /matches/:matchId/icebreaker. One answer each, never edited. A retry with the same text
     * returns the current state; a different second answer is 409 ALREADY_ANSWERED.
     */
    async answer(user: CurrentUser, matchId: string, raw: string) {
      const answer = raw.trim();
      if (answer.length < 1 || answer.length > ICEBREAKER_ANSWER_MAX) {
        throw new AppError(400, ErrorCode.VALIDATION_ERROR, 'Answers are 1–300 characters.', {
          details: { field: 'answer' },
        });
      }
      if (!isAcceptableText(answer)) {
        throw new AppError(
          400,
          ErrorCode.INVALID_TEXT,
          'Please remove links, contact details or words that are not allowed on Blinger.',
          { details: { field: 'answer' } },
        );
      }
      const { match, otherId, profile } = await load(user, matchId);
      const promptId = await promptOf(match);
      try {
        await models.IcebreakerResponse.create([{ matchId, memberId: user.id, promptId, answer }]);
      } catch (error) {
        if (!isDuplicateKey(error)) throw error;
        const existing = await models.IcebreakerResponse.findOne(
          { matchId, memberId: user.id },
          'answer',
        ).lean<{ answer: string }>();
        if (existing?.answer !== answer) {
          throw new AppError(409, ErrorCode.ALREADY_ANSWERED, 'You have already answered this question.');
        }
      }
      // The match may have ended while we wrote: never keep an answer for an ended match.
      if (!(await models.Match.exists({ _id: matchId, endedAt: null }))) {
        await models.IcebreakerResponse.deleteMany({ matchId });
        throw gone();
      }
      return (await detail(user, match, otherId, profile)).icebreaker;
    },

    /** POST /matches/:matchId/unmatch: ends it for both, quietly and for good. Idempotent. */
    async unmatch(user: CurrentUser, matchId: string) {
      await endByMember(user, matchId, 'unmatched');
    },

    /**
     * POST /matches/:matchId/close: Close kindly. Ends it for both like unmatch (never a lapse); the
     * other member sees a fixed, kind notice for 24 hours. Idempotent.
     */
    async close(user: CurrentUser, matchId: string) {
      await endByMember(user, matchId, 'closed');
    },

    /** GET /matches/habits: the caller's own cap, lapses and ladder level (plan 13). */
    async habits(user: CurrentUser) {
      return expiry.habits(user.id);
    },

    /**
     * GET /matches/:matchId/messages. Newest first, 50 a page. `before` pages back through history;
     * `after` returns only newer messages (oldest of them first in the page window, for polling).
     * Reading marks the conversation read for the caller only.
     */
    async messages(user: CurrentUser, matchId: string, input: { before?: string; after?: string }) {
      const before = input.before ? decodeMessageCursor(input.before) : null;
      const after = input.after ? decodeMessageCursor(input.after) : null;
      if ((input.before && !before) || (input.after && !after))
        throw AppError.badRequest('The cursor is invalid.');
      if (before && after) throw AppError.badRequest('Use either before or after, not both.');
      const { match } = await load(user, matchId);

      const filter: Record<string, unknown> = { matchId };
      if (before) {
        filter.$or = [
          { createdAt: trusted({ $lt: before.at }) },
          { createdAt: before.at, _id: trusted({ $lt: before.id }) },
        ];
      } else if (after) {
        filter.$or = [
          { createdAt: trusted({ $gt: after.at }) },
          { createdAt: after.at, _id: trusted({ $gt: after.id }) },
        ];
      }
      const ascending = after !== null;
      const rows = await models.Message.find(filter)
        .sort(ascending ? { createdAt: 1, _id: 1 } : { createdAt: -1, _id: -1 })
        .limit(MESSAGES_PAGE + 1)
        .lean<MessageLean[]>();
      const more = rows.length > MESSAGES_PAGE;
      const page = rows.slice(0, MESSAGES_PAGE);
      const newestFirst = ascending ? page.reverse() : page;

      if (isUnread(match, user.id)) {
        await models.Match.updateOne({ _id: matchId }, { $max: { [`readAt.${user.id}`]: clock.now() } });
      }
      const oldest = newestFirst[newestFirst.length - 1];
      return {
        items: newestFirst.map((m) => messageView(m, user.id)),
        // Older history exists (only meaningful when paging back; polling just asks again).
        nextCursor: !ascending && more && oldest ? encodeMessageCursor(oldest) : null,
      };
    },

    /**
     * POST /matches/:matchId/messages. Text checks, then the in-a-row limit; a retried `clientId`
     * returns the stored message instead of sending twice.
     */
    async send(user: CurrentUser, matchId: string, input: { body: string; clientId: string }) {
      const body = input.body.trim();
      if (body.length < 1 || body.length > MESSAGE_MAX) {
        throw new AppError(400, ErrorCode.VALIDATION_ERROR, 'Messages are 1–1000 characters.', {
          details: { field: 'body' },
        });
      }
      if (!isAcceptableChatText(body)) {
        throw new AppError(
          400,
          ErrorCode.INVALID_TEXT,
          'Please remove links or words that are not allowed on Blinger.',
          {
            details: { field: 'body' },
          },
        );
      }
      const { otherId } = await load(user, matchId);
      const key = { matchId, senderId: user.id, clientId: input.clientId };
      const existing = await models.Message.findOne(key).lean<MessageLean>();
      if (existing) return messageView(existing, user.id);

      const theirLast = await models.Message.findOne({ matchId, senderId: otherId }, 'createdAt _id')
        .sort({ createdAt: -1, _id: -1 })
        .lean<{ _id: Types.ObjectId; createdAt: Date }>();
      const sinceTheirs: Record<string, unknown> = { matchId, senderId: user.id };
      if (theirLast) {
        sinceTheirs.$or = [
          { createdAt: trusted({ $gt: theirLast.createdAt }) },
          { createdAt: theirLast.createdAt, _id: trusted({ $gt: theirLast._id }) },
        ];
      }
      if ((await models.Message.countDocuments(sinceTheirs)) >= MESSAGES_IN_A_ROW) {
        throw new AppError(429, ErrorCode.MESSAGE_LIMIT, 'Wait for a reply before sending more messages.', {
          retryAfter: 60,
        });
      }

      const now = clock.now();
      let saved: MessageLean;
      try {
        const [doc] = await models.Message.create([{ ...key, body, createdAt: now }]);
        if (!doc) throw new Error('message insert returned nothing');
        saved = doc.toObject();
      } catch (error) {
        if (!isDuplicateKey(error)) throw error;
        const winner = await models.Message.findOne(key).lean<MessageLean>();
        if (!winner) throw error;
        return messageView(winner, user.id);
      }

      const sentAt = saved.createdAt;
      // Only move the preview forward (two quick sends can finish out of order).
      const moved = await models.Match.updateOne(
        {
          _id: matchId,
          endedAt: null,
          $or: [
            { 'lastMessage.sentAt': trusted({ $exists: false }) },
            { 'lastMessage.sentAt': trusted({ $lte: sentAt }) },
          ],
        },
        {
          $set: { lastMessage: { senderId: user.id, body: preview(body), sentAt } },
          $max: { lastActivityAt: now },
        },
      );
      if (moved.matchedCount === 0 && !(await models.Match.exists({ _id: matchId, endedAt: null }))) {
        // The match ended while we wrote: never keep messages for an ended match.
        await models.Message.deleteMany({ matchId });
        throw gone();
      }
      await deps.notify?.newMessage(matchId, user.id).catch(() => undefined);
      return messageView(saved, user.id);
    },

    /** GET /matches/unread-count: conversations whose latest message you haven't read. */
    async unreadCount(user: CurrentUser) {
      await expiry.expireDue(user.id);
      const candidates = await models.Match.find(
        {
          endedAt: null,
          ...memberOf(user.id),
          'lastMessage.senderId': trusted({ $exists: true, $ne: user.id }),
        },
        '_id userA userB createdAt lastMessage readAt',
      )
        .limit(500)
        .lean<MatchLean[]>()
        .then((rows) => rows.map(normaliseReadAt).filter((m) => isUnread(m, user.id)));
      if (candidates.length === 0) return { count: 0 };
      const otherIds = candidates.map((m) => other(m, user.id));
      const [shown, blocks] = await Promise.all([
        models.Profile.find({ ...profiles.showableFilter(), _id: trusted({ $in: otherIds }) }, '_id').lean<
          { _id: string }[]
        >(),
        models.Block.find(
          {
            $or: [
              { blockerId: user.id, blockedId: trusted({ $in: otherIds }) },
              { blockedId: user.id, blockerId: trusted({ $in: otherIds }) },
            ],
          },
          'blockerId blockedId',
        ).lean<{ blockerId: string; blockedId: string }[]>(),
      ]);
      const visible = new Set(shown.map((p) => p._id));
      const blocked = new Set(blocks.map((b) => (b.blockerId === user.id ? b.blockedId : b.blockerId)));
      return { count: otherIds.filter((id) => visible.has(id) && !blocked.has(id)).length };
    },
  };
}

export type MatchesService = ReturnType<typeof createMatchesService>;
