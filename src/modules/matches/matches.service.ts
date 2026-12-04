import { trusted } from 'mongoose';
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
import { isAcceptableText } from '../profiles/text-guards.js';
import type { CurrentUser } from '../users/users.service.js';
import { ICEBREAKER_ANSWER_MAX, ICEBREAKER_BY_ID, promptIdFor } from './icebreaker-prompts.js';

export const MATCHES_PAGE = 30;

export type IcebreakerStatus = 'your_turn' | 'waiting' | 'revealed';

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
}
interface ResponseLean {
  matchId: string;
  memberId: string;
  answer: string;
}

const gone = () => AppError.notFound('This match is no longer available.');
const other = (m: MatchLean, me: string) => (m.userA === me ? m.userB : m.userA);
const memberOf = (userId: string) => ({ $or: [{ userA: userId }, { userB: userId }] });

/** Cursor: `<createdAt ms>-<match id>`, newest first. */
function encodeCursor(m: MatchLean) {
  return `${m.createdAt.getTime()}-${m._id}`;
}
function decodeCursor(cursor: string): { at: Date; id: string } | null {
  const dash = cursor.indexOf('-');
  const ms = Number(cursor.slice(0, dash));
  if (dash < 1 || !Number.isFinite(ms)) return null;
  return { at: new Date(ms), id: cursor.slice(dash + 1) };
}

/**
 * The matches list, one match, Break the Ice and unmatch. The actor always comes from the verified
 * session; a match the actor isn't in, an ended match and a blocked pair all look the same: 404.
 */
export function createMatchesService(deps: { models: Models; profiles: ProfilesService; clock: Clock }) {
  const { models, profiles, clock } = deps;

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
    }).lean<MatchLean>();
    if (!match) throw gone();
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
      profile: profiles.view(profile),
      icebreaker: icebreakerFor(await promptOf(match), user.id, otherId, rows),
    };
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
      }[] = [];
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
                { createdAt: trusted({ $lt: position.at }) },
                { createdAt: position.at, _id: trusted({ $lt: position.id }) },
              ],
            },
          ];
        }
        const batch = await models.Match.find(filter)
          .sort({ createdAt: -1, _id: -1 })
          .limit(MATCHES_PAGE + 1)
          .lean<MatchLean[]>();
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
          });
        }
        if (last) position = { at: last.createdAt, id: last._id };
      }
      return { items, nextCursor: more && last ? encodeCursor(last) : null };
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
      const match = await models.Match.findOne({ _id: matchId, ...memberOf(user.id) }, '_id endedAt').lean<{
        _id: string;
        endedAt?: Date | null;
      }>();
      if (!match) throw gone();
      if (!match.endedAt) {
        await models.Match.updateOne(
          { _id: matchId, endedAt: null },
          { $set: { endedAt: clock.now(), endedReason: 'unmatched' } },
        );
      }
      await models.IcebreakerResponse.deleteMany({ matchId });
    },
  };
}

export type MatchesService = ReturnType<typeof createMatchesService>;
