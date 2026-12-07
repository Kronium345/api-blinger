import { trusted } from 'mongoose';
import type { Models } from '../../database/models.js';
import type { PushProvider } from '../../integrations/expo/push.provider.js';
import { enqueue } from '../../jobs/outbox.js';
import type { Clock } from '../../lib/clock.js';
import type { Logger } from '../../lib/logger.js';
import { turnOf, type ExpiringMatch, type MatchExpiry } from '../matches/match-expiry.js';
import type { CurrentUser } from '../users/users.service.js';
import type { PushPlatform } from './notification.model.js';
import { PREF_FOR, PUSH_KINDS, PUSH_TEXTS, type PushKind } from './notification-texts.js';

export const PUSH_SEND_JOB = 'push.send';
export const PUSH_REMINDER_JOB = 'push.reminder';
export const PUSH_RECEIPTS_JOB = 'push.receipts';

/** One new-message push per recipient per match per window (owner's decision, plan 15). */
export const MESSAGE_PUSH_WINDOW_MS = 15 * 60_000;
/** The reminder goes out this long before a waiting match ends (same as plan 13's local reminder). */
export const REMINDER_LEAD_MS = 12 * 60 * 60_000;
const RECEIPT_DELAY_MS = 15 * 60_000;

export interface NotificationPrefs {
  matches: boolean;
  messages: boolean;
  reminders: boolean;
}
const DEFAULT_PREFS: NotificationPrefs = { matches: true, messages: true, reminders: true };

const FIELDS = '_id userA userB createdAt lastActivityAt lastMessage endedAt';
type MatchLean = ExpiringMatch & { endedAt: Date | null };

/**
 * Plan 15: push devices, per-type switches and the four fixed, nameless notifications. Events only
 * enqueue outbox jobs; the worker checks everything again when it sends (switches, blocks, account
 * status, whether the match is still active), so a late job never sends something out of date.
 * Logs carry ids and counts only, never tokens.
 */
export function createNotificationsService(deps: {
  models: Models;
  clock: Clock;
  logger: Logger;
  push: PushProvider;
  expiry: Pick<MatchExpiry, 'deadlineOf'>;
}) {
  const { models, clock, push, expiry } = deps;
  const log = deps.logger.child({ component: 'push' });

  async function prefsOf(userId: string): Promise<NotificationPrefs> {
    const doc = await models.NotificationPrefs.findById(userId).lean<NotificationPrefs | null>();
    return doc
      ? { matches: doc.matches, messages: doc.messages, reminders: doc.reminders }
      : { ...DEFAULT_PREFS };
  }

  async function blockedEitherWay(a: string, b: string) {
    return (
      (await models.Block.exists({
        $or: [
          { blockerId: a, blockedId: b },
          { blockerId: b, blockedId: a },
        ],
      })) !== null
    );
  }

  async function sendKey(kind: PushKind, userId: string, ref: string, payload: Record<string, unknown>) {
    await enqueue(
      models,
      { key: `push:${kind}:${userId}:${ref}`, type: PUSH_SEND_JOB, payload },
      clock.now(),
    );
  }

  /** Whether `kind` may still go to `userId` right now (checked when the job runs). */
  async function allowed(kind: PushKind, userId: string, matchId: string | undefined): Promise<boolean> {
    const user = await models.User.findById(userId, 'status').lean<{ status: string }>();
    if (!user) return false;
    // Suspended members get account notices only; nothing for deleted, pending or deleting accounts.
    if (user.status !== 'active' && !(user.status === 'suspended' && kind === 'account')) return false;
    const pref = PREF_FOR[kind];
    if (pref && !(await prefsOf(userId))[pref]) return false;
    if (matchId) {
      const match = await models.Match.findById(matchId, FIELDS).lean<MatchLean>();
      if (!match || match.endedAt) return false;
      const other = match.userA === userId ? match.userB : match.userA;
      if (match.userA !== userId && match.userB !== userId) return false;
      if (await blockedEitherWay(userId, other)) return false;
    }
    return true;
  }

  async function deliver(kind: PushKind, userId: string, matchId?: string) {
    if (!(await allowed(kind, userId, matchId))) return;
    const devices = await models.PushDevice.find({ userId }, '_id').lean<{ _id: string }[]>();
    if (devices.length === 0) return;
    const text = PUSH_TEXTS[kind];
    const data: Record<string, string> = { kind, ...(matchId ? { matchId } : {}) };
    const tickets = await push.send(
      devices.map((d) => ({
        to: d._id,
        title: text.title,
        body: text.body,
        channelId: text.channelId,
        data,
      })),
    );
    const dead = tickets.filter((t) => t.errorCode === 'DeviceNotRegistered').map((t) => t.token);
    if (dead.length) await models.PushDevice.deleteMany({ _id: trusted({ $in: dead }) });
    const receipts = tickets.flatMap((t) => (t.receiptId ? [{ id: t.receiptId, token: t.token }] : []));
    if (receipts.length) {
      const now = clock.now();
      await models.Outbox.create([
        {
          key: `push:receipts:${receipts[0]?.id ?? now.getTime()}`,
          type: PUSH_RECEIPTS_JOB,
          payload: { receipts },
          status: 'pending',
          attempts: 0,
          availableAt: new Date(now.getTime() + RECEIPT_DELAY_MS),
        },
      ]).catch(() => undefined);
    }
    log.info({ kind, userId, devices: devices.length, removed: dead.length }, 'Push sent');
  }

  return {
    /** GET /notifications/preferences */
    async preferences(user: CurrentUser): Promise<NotificationPrefs> {
      return prefsOf(user.id);
    },

    /** PUT /notifications/preferences (partial). */
    async updatePreferences(
      user: CurrentUser,
      input: Partial<NotificationPrefs>,
    ): Promise<NotificationPrefs> {
      const set: Partial<NotificationPrefs> = {};
      const onInsert: Partial<NotificationPrefs> = {};
      for (const key of Object.keys(DEFAULT_PREFS) as (keyof NotificationPrefs)[]) {
        const value = input[key];
        if (typeof value === 'boolean') set[key] = value;
        else onInsert[key] = DEFAULT_PREFS[key];
      }
      await models.NotificationPrefs.updateOne(
        { _id: user.id },
        { $set: set, $setOnInsert: onInsert },
        { upsert: true },
      );
      return prefsOf(user.id);
    },

    /** PUT /notifications/device: the token moves to this member if another account had it. */
    async registerDevice(user: CurrentUser, input: { token: string; platform: PushPlatform }) {
      await models.PushDevice.updateOne(
        { _id: input.token },
        { $set: { userId: user.id, platform: input.platform } },
        { upsert: true },
      );
    },

    /** DELETE /notifications/device: only the member's own token. */
    async removeDevice(user: CurrentUser, token: string) {
      await models.PushDevice.deleteOne({ _id: token, userId: user.id });
    },

    /** Account deletion and finalised bans. */
    async deleteAllFor(userId: string) {
      await models.PushDevice.deleteMany({ userId });
      await models.NotificationPrefs.deleteOne({ _id: userId });
      await models.PushThrottle.deleteMany({ userId });
    },

    /** A like became a match: both members (idempotent per match). */
    async newMatch(matchId: string) {
      const match = await models.Match.findById(matchId, FIELDS).lean<MatchLean>();
      if (!match) return;
      for (const userId of [match.userA, match.userB]) {
        await sendKey('match', userId, matchId, { kind: 'match', userId, matchId });
      }
      await this.scheduleReminders(matchId);
    },

    /** A message was sent: the other member, at most once per match per window. */
    async newMessage(matchId: string, senderId: string) {
      const match = await models.Match.findById(matchId, FIELDS).lean<MatchLean>();
      if (!match || match.endedAt) return;
      const recipient = match.userA === senderId ? match.userB : match.userA;
      const now = clock.now();
      try {
        // Matches only an expired window (or none): a live window makes the upsert's insert collide.
        await models.PushThrottle.updateOne(
          { _id: `${recipient}:${matchId}`, until: trusted({ $lte: now }) },
          { $set: { userId: recipient, until: new Date(now.getTime() + MESSAGE_PUSH_WINDOW_MS) } },
          { upsert: true },
        );
      } catch (error) {
        if ((error as { code?: number }).code === 11000) return;
        throw error;
      }
      await sendKey('message', recipient, `${matchId}:${now.getTime()}`, {
        kind: 'message',
        userId: recipient,
        matchId,
      });
      await this.scheduleReminders(matchId);
    },

    /**
     * Queues the "waiting on you" reminder for whoever holds the turn (both before the first message).
     * Keyed on the deadline, so a moved deadline queues a new job and the old one does nothing.
     */
    async scheduleReminders(matchId: string) {
      const match = await models.Match.findById(matchId, FIELDS).lean<MatchLean>();
      if (!match || match.endedAt) return;
      const deadline = expiry.deadlineOf(match);
      const now = clock.now();
      if (deadline.getTime() <= now.getTime() + 60_000) return;
      const at = new Date(Math.max(deadline.getTime() - REMINDER_LEAD_MS, now.getTime() + 60_000));
      for (const userId of [match.userA, match.userB]) {
        if (turnOf(match, userId) === 'theirs') continue;
        await enqueue(
          models,
          {
            key: `push:reminder:${matchId}:${userId}:${deadline.getTime()}`,
            type: PUSH_REMINDER_JOB,
            payload: { userId, matchId, deadline: deadline.toISOString() },
          },
          at,
        );
      }
    },

    /** A moderation decision the member should look at (warning, removal, suspension, ban, appeal). */
    async accountUpdate(memberId: string, ref: string) {
      await sendKey('account', memberId, ref, { kind: 'account', userId: memberId });
    },

    /** Outbox handlers. */
    handlers: {
      [PUSH_SEND_JOB]: async (payload: Record<string, unknown>) => {
        const kind = String(payload.kind) as PushKind;
        if (!PUSH_KINDS.includes(kind)) return;
        const matchId = typeof payload.matchId === 'string' ? payload.matchId : undefined;
        await deliver(kind, String(payload.userId), matchId);
      },
      [PUSH_REMINDER_JOB]: async (payload: Record<string, unknown>) => {
        const userId = String(payload.userId);
        const matchId = String(payload.matchId);
        const match = await models.Match.findById(matchId, FIELDS).lean<MatchLean>();
        if (!match || match.endedAt) return;
        // Only if nothing has changed: same deadline, still this member's move.
        if (expiry.deadlineOf(match).toISOString() !== String(payload.deadline)) return;
        if (turnOf(match, userId) === 'theirs') return;
        await deliver('reminder', userId, matchId);
      },
      [PUSH_RECEIPTS_JOB]: async (payload: Record<string, unknown>) => {
        const list = (payload.receipts ?? []) as { id: string; token: string }[];
        const answers = await push.receipts(list.map((r) => r.id));
        const deadIds = new Set(
          answers.filter((a) => a.errorCode === 'DeviceNotRegistered').map((a) => a.id),
        );
        const dead = list.filter((r) => deadIds.has(r.id)).map((r) => r.token);
        if (dead.length) await models.PushDevice.deleteMany({ _id: trusted({ $in: dead }) });
        const failed = answers.filter((a) => a.status === 'error').length;
        if (failed) log.warn({ failed, removed: dead.length }, 'Push receipts with errors');
      },
    },
  };
}

export type NotificationsService = ReturnType<typeof createNotificationsService>;
