import { strToU8, zipSync, type Zippable } from 'fflate';
import { trusted, type mongo } from 'mongoose';
import type { Readable } from 'node:stream';
import type { Models } from '../../database/models.js';
import type { Clock } from '../../lib/clock.js';
import { ICEBREAKER_BY_ID } from '../matches/icebreaker-prompts.js';

/**
 * Plan 17: a member's copy of their own data (UK GDPR access and portability).
 *
 * Every field is listed by name in a projection: a field added to a model later stays OUT of the
 * export until someone adds it here on purpose. Other members appear only by first name. Never
 * included: other members' ids or profiles, who reported this member or how many times, moderator
 * names or notes, ban hashes, push or refresh tokens, billing ids, who liked or passed this member.
 */

const iso = (d: Date | null | undefined) => (d ? d.toISOString() : null);

function signInMethod(issuer: string | undefined): 'email' | 'apple' | 'google' | 'other' {
  if (issuer === 'email') return 'email';
  if (issuer?.includes('apple')) return 'apple';
  if (issuer?.includes('google')) return 'google';
  return 'other';
}

async function readAll(stream: Readable): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of stream)
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array));
  return Buffer.concat(chunks);
}

const README = `Your Blinger data
=================

data.json holds everything Blinger keeps about you, in these sections:

- account: when you joined, how you sign in, your account status, and when we sent your one welcome email.
- profile: what you entered in onboarding and Edit profile. Your birth date and "Show me" are private to you.
- agreements and consents: what you accepted or agreed to, with versions and dates.
- selfIdentification: how you identify, only if you chose to share it.
- photos: your photos (the image files are in the photos folder), in the order members see them.
- likesAndPasses: the people you liked (first name and date) and how many you passed.
- matches: your current matches, shown by first name, with your Break the Ice answers and the full conversation.
- blocks and reports: the people you blocked or reported, by first name, and what happened to each report.
- moderation: any decisions our team made about your account and your appeals.
- lapsedMatches: when a match ended while it was your turn (kept 30 days).
- subscription, sparkCoach and notifications: your plan, how many Spark Coach requests you used, and your alert switches.

Other members are shown only by their first name. Ended matches and their messages are deleted when
they end, so they aren't here. To delete your account, go to Profile > Delete account.
`;

/** How often a member may download their data. */
export const EXPORT_INTERVAL_MS = 60 * 60_000;

export interface DataExport {
  json: Record<string, unknown>;
  photos: Buffer[];
}

export function createDataExport(deps: {
  models: Models;
  clock: Clock;
  readPhoto: (fileId: mongo.ObjectId) => Readable;
}) {
  const { models } = deps;

  /** First names for other members' ids; a deleted or missing member becomes "A former member". */
  async function firstNames(ids: string[]): Promise<Map<string, string>> {
    const unique = [...new Set(ids)];
    if (unique.length === 0) return new Map();
    const rows = await models.Profile.find({ _id: trusted({ $in: unique }) }, { displayName: 1 }).lean<
      { _id: string; displayName: string }[]
    >();
    return new Map(rows.map((r) => [r._id, r.displayName]));
  }

  return {
    /**
     * One export per member per hour. Returns null when allowed (and records it), otherwise the seconds
     * to wait. Atomic: the upsert only matches an expired slot, so a duplicate key means "too soon".
     */
    async claim(userId: string): Promise<number | null> {
      const now = deps.clock.now();
      const until = new Date(now.getTime() + EXPORT_INTERVAL_MS);
      try {
        await models.ExportRequest.updateOne(
          { _id: userId, until: trusted({ $lte: now }) },
          { $set: { until } },
          { upsert: true },
        );
        return null;
      } catch (error) {
        if ((error as { code?: number }).code !== 11000) throw error;
        const slot = await models.ExportRequest.findById(userId, { until: 1 }).lean<{ until: Date } | null>();
        return Math.max(1, Math.ceil(((slot?.until.getTime() ?? now.getTime()) - now.getTime()) / 1000));
      }
    },

    /** Gives the hour back when an export failed, so the member can retry at once. */
    async release(userId: string): Promise<void> {
      await models.ExportRequest.deleteOne({ _id: userId });
    },

    async build(userId: string): Promise<DataExport> {
      const user = await models.User.findById(userId, {
        status: 1,
        createdAt: 1,
        providerIssuer: 1,
        verifiedEmail: 1,
        adultEligibility: 1,
        'ageAssurance.status': 1,
        'ageAssurance.reason': 1,
        'ageAssurance.method': 1,
        'ageAssurance.decidedAt': 1,
        billingId: 1,
        welcomeEmailSentAt: 1,
      }).lean<{
        status: string;
        createdAt?: Date;
        providerIssuer?: string;
        verifiedEmail?: string;
        adultEligibility?: { status?: string; verifiedAt?: Date };
        ageAssurance?: { status?: string; reason?: string; method?: string; decidedAt?: Date };
        billingId: string;
        welcomeEmailSentAt?: Date;
      } | null>();
      if (!user) throw new Error('export: user not found');

      const [
        profile,
        agreements,
        consents,
        identity,
        photos,
        likes,
        passCount,
        matches,
        blocks,
        reports,
        actions,
        appeals,
        lapses,
        subscription,
        usage,
        prefs,
        deviceCount,
      ] = await Promise.all([
        models.Profile.findById(userId, {
          displayName: 1,
          birthDate: 1,
          areaLabel: 1,
          gender: 1,
          showMe: 1,
          goals: 1,
          interests: 1,
          customInterests: 1,
          bio: 1,
          prompt: 1,
          createdAt: 1,
          updatedAt: 1,
        }).lean<{
          displayName: string;
          birthDate?: Date;
          areaLabel: string;
          gender?: string;
          showMe?: string;
          goals: string[];
          interests: string[];
          customInterests: string[];
          bio: string;
          prompt?: { question?: string; answer?: string };
          createdAt?: Date;
          updatedAt?: Date;
        } | null>(),
        models.Agreement.find({ userId }, { document: 1, version: 1, acceptedAt: 1 })
          .sort({ acceptedAt: 1 })
          .lean<{ document: string; version: string; acceptedAt: Date }[]>(),
        models.Consent.find({ userId }, { purpose: 1, version: 1, grantedAt: 1, withdrawnAt: 1 })
          .sort({ grantedAt: 1 })
          .lean<{ purpose: string; version: string; grantedAt: Date; withdrawnAt?: Date | null }[]>(),
        models.SelfIdentification.findById(userId, { identities: 1, updatedAt: 1 }).lean<{
          identities: string[];
          updatedAt?: Date;
        } | null>(),
        models.Photo.find(
          { ownerId: userId, deletedAt: null },
          { position: 1, fullFileId: 1, width: 1, height: 1, status: 1, faceCheck: 1, createdAt: 1 },
        )
          .sort({ position: 1 })
          .lean<
            {
              position: number;
              fullFileId: mongo.ObjectId;
              width: number;
              height: number;
              status: string;
              faceCheck: string;
              createdAt?: Date;
            }[]
          >(),
        models.Decision.find({ actorId: userId, action: 'like' }, { targetId: 1, createdAt: 1 })
          .sort({ createdAt: 1 })
          .lean<{ targetId: string; createdAt?: Date }[]>(),
        models.Decision.countDocuments({ actorId: userId, action: 'pass' }),
        models.Match.find(
          { $or: [{ userA: userId }, { userB: userId }], endedAt: null },
          { userA: 1, userB: 1, createdAt: 1, lastActivityAt: 1, icebreakerPromptId: 1 },
        )
          .sort({ createdAt: 1 })
          .lean<
            {
              _id: string;
              userA: string;
              userB: string;
              createdAt?: Date;
              lastActivityAt?: Date;
              icebreakerPromptId?: string;
            }[]
          >(),
        models.Block.find({ blockerId: userId }, { blockedId: 1, createdAt: 1 }).lean<
          { blockedId: string; createdAt?: Date }[]
        >(),
        models.Report.find(
          { reporterId: userId },
          { targetId: 1, reason: 1, status: 1, createdAt: 1, closedAt: 1 },
        )
          .sort({ createdAt: 1 })
          .lean<{ targetId: string; reason: string; status: string; createdAt?: Date; closedAt?: Date }[]>(),
        models.ModerationAction.find(
          { memberId: userId },
          { kind: 1, category: 1, part: 1, createdAt: 1, endsAt: 1, banFinalizeAt: 1, endedAt: 1 },
        )
          .sort({ createdAt: 1 })
          .lean<
            {
              _id: string;
              kind: string;
              category?: string;
              part?: string;
              createdAt?: Date;
              endsAt?: Date;
              banFinalizeAt?: Date;
              endedAt?: Date;
            }[]
          >(),
        models.Appeal.find(
          { memberId: userId },
          { actionId: 1, text: 1, status: 1, reply: 1, createdAt: 1, decidedAt: 1 },
        )
          .sort({ createdAt: 1 })
          .lean<
            {
              actionId: string;
              text: string;
              status: string;
              reply?: string;
              createdAt?: Date;
              decidedAt?: Date;
            }[]
          >(),
        models.MatchLapse.find({ memberId: userId }, { kind: 1, at: 1 })
          .sort({ at: 1 })
          .lean<{ kind: string; at: Date }[]>(),
        models.Subscription.findOne(
          { billingId: user.billingId },
          {
            'items.productId': 1,
            'items.store': 1,
            'items.status': 1,
            'items.willRenew': 1,
            'items.currentPeriodEndsAt': 1,
            'items.givesAccess': 1,
          },
        ).lean<{
          items: {
            productId: string | null;
            store: string;
            status: string;
            willRenew: boolean | null;
            currentPeriodEndsAt: Date | null;
            givesAccess: boolean;
          }[];
        } | null>(),
        models.UsageCounter.find({ userId }, { feature: 1, period: 1, used: 1 })
          .sort({ period: 1 })
          .lean<{ feature: string; period: string; used: number }[]>(),
        models.NotificationPrefs.findById(userId, { matches: 1, messages: 1, reminders: 1 }).lean<{
          matches: boolean;
          messages: boolean;
          reminders: boolean;
        } | null>(),
        models.PushDevice.countDocuments({ userId }),
      ]);

      const partnerOf = (m: { userA: string; userB: string }) => (m.userA === userId ? m.userB : m.userA);
      const names = await firstNames([
        ...likes.map((l) => l.targetId),
        ...matches.map(partnerOf),
        ...blocks.map((b) => b.blockedId),
        ...reports.map((r) => r.targetId),
      ]);
      const nameOf = (id: string) => names.get(id) ?? 'A former member';

      const matchIds = matches.map((m) => m._id);
      const [messages, answers] = await Promise.all([
        matchIds.length
          ? models.Message.find(
              { matchId: trusted({ $in: matchIds }) },
              { matchId: 1, senderId: 1, body: 1, createdAt: 1 },
            )
              .sort({ createdAt: 1 })
              .lean<{ matchId: string; senderId: string; body: string; createdAt: Date }[]>()
          : Promise.resolve([]),
        matchIds.length
          ? models.IcebreakerResponse.find(
              { matchId: trusted({ $in: matchIds }) },
              { matchId: 1, memberId: 1, answer: 1 },
            ).lean<{ matchId: string; memberId: string; answer: string }[]>()
          : Promise.resolve([]),
      ]);

      const matchViews = matches.map((m) => {
        const mine = answers.find((a) => a.matchId === m._id && a.memberId === userId);
        const theirs = answers.find((a) => a.matchId === m._id && a.memberId !== userId);
        return {
          with: nameOf(partnerOf(m)),
          matchedAt: iso(m.createdAt),
          lastActivityAt: iso(m.lastActivityAt),
          breakTheIce: {
            question: m.icebreakerPromptId ? (ICEBREAKER_BY_ID.get(m.icebreakerPromptId) ?? null) : null,
            yourAnswer: mine?.answer ?? null,
            // Their answer is yours to see only once both of you answered (as in the app).
            theirAnswer: mine && theirs ? theirs.answer : null,
          },
          messages: messages
            .filter((msg) => msg.matchId === m._id)
            .map((msg) => ({
              from: msg.senderId === userId ? 'you' : 'they',
              text: msg.body,
              sentAt: iso(msg.createdAt),
            })),
        };
      });

      const photoBytes = await Promise.all(photos.map((p) => readAll(deps.readPhoto(p.fullFileId))));
      const appealFor = new Map(appeals.map((a) => [a.actionId, a]));

      const json = {
        exportedAt: iso(deps.clock.now()),
        about: 'Your Blinger data. See README.txt for what each section means.',
        account: {
          id: userId,
          signInMethod: signInMethod(user.providerIssuer),
          email: user.providerIssuer === 'email' ? (user.verifiedEmail ?? null) : null,
          status: user.status,
          joinedAt: iso(user.createdAt),
          adultCheck: user.adultEligibility?.status ?? 'unverified',
          // Plan 22: only the outcome; Blinger never holds the ID, the selfie or the date on the ID.
          ageCheck: user.ageAssurance?.status
            ? {
                status: user.ageAssurance.status,
                reason: user.ageAssurance.reason ?? null,
                method: user.ageAssurance.method ?? null,
                decidedAt: user.ageAssurance.decidedAt ? iso(user.ageAssurance.decidedAt) : null,
              }
            : null,
          welcomeEmailSentAt: user.welcomeEmailSentAt ? iso(user.welcomeEmailSentAt) : null,
        },
        profile: profile
          ? {
              name: profile.displayName,
              birthDate: profile.birthDate ? profile.birthDate.toISOString().slice(0, 10) : null,
              area: profile.areaLabel,
              gender: profile.gender ?? null,
              showMe: profile.showMe ?? null,
              goals: profile.goals,
              interests: profile.interests,
              customInterests: profile.customInterests,
              bio: profile.bio,
              prompt: profile.prompt?.question
                ? { question: profile.prompt.question, answer: profile.prompt.answer ?? '' }
                : null,
              createdAt: iso(profile.createdAt),
              updatedAt: iso(profile.updatedAt),
            }
          : null,
        agreements: agreements.map((a) => ({
          document: a.document,
          version: a.version,
          acceptedAt: iso(a.acceptedAt),
        })),
        consents: consents.map((c) => ({
          purpose: c.purpose,
          version: c.version,
          grantedAt: iso(c.grantedAt),
          withdrawnAt: iso(c.withdrawnAt),
        })),
        selfIdentification: identity
          ? { identities: identity.identities, savedAt: iso(identity.updatedAt) }
          : null,
        photos: photos.map((p, i) => ({
          file: `photos/${String(i + 1)}.jpg`,
          order: i + 1,
          width: p.width,
          height: p.height,
          shownToOthers: p.status === 'visible',
          mainPhotoCheck: p.faceCheck,
          addedAt: iso(p.createdAt),
        })),
        likesAndPasses: {
          likes: likes.map((l) => ({ name: nameOf(l.targetId), at: iso(l.createdAt) })),
          passes: passCount,
        },
        matches: matchViews,
        blocks: blocks.map((b) => ({ name: nameOf(b.blockedId), at: iso(b.createdAt) })),
        reports: reports.map((r) => ({
          about: nameOf(r.targetId),
          reason: r.reason,
          status: r.status,
          at: iso(r.createdAt),
          closedAt: iso(r.closedAt),
        })),
        moderation: actions.map((a) => {
          const appeal = appealFor.get(a._id);
          return {
            decision: a.kind,
            category: a.category ?? null,
            removed: a.part ?? null,
            at: iso(a.createdAt),
            endsAt: iso(a.kind === 'ban' ? a.banFinalizeAt : a.endsAt),
            endedAt: iso(a.endedAt),
            appeal: appeal
              ? {
                  yourText: appeal.text,
                  status: appeal.status,
                  reply: appeal.reply ?? null,
                  at: iso(appeal.createdAt),
                  decidedAt: iso(appeal.decidedAt),
                }
              : null,
          };
        }),
        lapsedMatches: lapses.map((l) => ({ kind: l.kind, at: iso(l.at) })),
        subscription: (subscription?.items ?? []).map((s) => ({
          product: s.productId,
          store: s.store,
          status: s.status,
          active: s.givesAccess,
          willRenew: s.willRenew,
          currentPeriodEndsAt: iso(s.currentPeriodEndsAt),
        })),
        sparkCoach: usage
          .filter((u) => u.feature === 'ai')
          .map((u) => ({ period: u.period, requestsUsed: u.used })),
        usage: usage
          .filter((u) => u.feature !== 'ai')
          .map((u) => ({ feature: u.feature, period: u.period, used: u.used })),
        notifications: {
          newMatches: prefs?.matches ?? true,
          newMessages: prefs?.messages ?? true,
          matchReminders: prefs?.reminders ?? true,
          devicesRegistered: deviceCount,
        },
      };
      return { json, photos: photoBytes };
    },
  };
}

export type DataExportService = ReturnType<typeof createDataExport>;

/** Packs the export: data.json, README.txt and photos/N.jpg. Photos are already JPEG, so stored, not compressed. */
export function zipExport(data: DataExport): Uint8Array {
  const files: Zippable = {
    'data.json': strToU8(JSON.stringify(data.json, null, 2)),
    'README.txt': strToU8(README),
  };
  data.photos.forEach((bytes, i) => {
    files[`photos/${String(i + 1)}.jpg`] = [new Uint8Array(bytes), { level: 0 }];
  });
  return zipSync(files, { level: 6 });
}
