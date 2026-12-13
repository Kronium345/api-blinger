import { trusted } from 'mongoose';
import type { AgeStatus } from '../age-assurance/age-assurance.rules.js';
import type { Models } from '../../database/models.js';
import { enqueue, isDuplicateKey } from '../../jobs/outbox.js';
import type { Clock } from '../../lib/clock.js';
import { AppError } from '../../lib/errors.js';
import type { VerifiedAccessToken } from '../auth/access-token.js';
import type { VerifiedIdentity } from '../auth/identity-provider.js';
import type { BanList } from '../moderation/ban-list.js';
import type { UserStatus } from './user.model.js';

export const DELETE_USER_JOB = 'user.delete';

/** The server-side view of the signed-in user. Never contains provider identity or email. */
export interface CurrentUser {
  id: string;
  billingId: string;
  status: UserStatus;
  roles: string[];
  adultEligibility: { status: 'unverified' | 'verified' | 'failed'; verifiedAt: Date | null };
  /** Plan 22: the recorded age assurance status (null = never assessed). */
  ageAssurance: { status: AgeStatus | null };
  createdAt: Date;
}

interface UserLean {
  _id: string;
  billingId: string;
  status: UserStatus;
  roles?: string[];
  adultEligibility?: { status?: string | null; verifiedAt?: Date | null } | null;
  ageAssurance?: { status?: AgeStatus | null } | null;
  createdAt?: Date;
}

function toCurrentUser(doc: UserLean): CurrentUser {
  const status = doc.adultEligibility?.status;
  return {
    id: doc._id,
    billingId: doc.billingId,
    status: doc.status,
    roles: doc.roles ?? [],
    adultEligibility: {
      status: status === 'verified' || status === 'failed' ? status : 'unverified',
      verifiedAt: doc.adultEligibility?.verifiedAt ?? null,
    },
    ageAssurance: { status: doc.ageAssurance?.status ?? null },
    createdAt: doc.createdAt ?? new Date(0),
  };
}

export function createUsersService(deps: { models: Models; clock: Clock; bans?: BanList }) {
  const { models, clock, bans } = deps;

  /**
   * Plan 14: back to normal after a suspension ends (lifted, restored or overturned). The profile is
   * visible again; matches that ended don't come back. Returns whether the account changed.
   */
  async function reinstate(userId: string): Promise<boolean> {
    const hasProfile = Boolean(await models.Profile.exists({ _id: userId }));
    const updated = await models.User.updateOne(
      { _id: userId, status: 'suspended' },
      { $set: { status: hasProfile ? 'active' : 'pending' } },
    );
    if (updated.modifiedCount !== 1) return false;
    if (hasProfile) await models.Profile.updateOne({ _id: userId }, { $set: { visible: true } });
    return true;
  }

  /** A timed suspension past its end lifts itself the next time the account is read (no scheduler). */
  async function liftIfDue(doc: UserLean): Promise<UserLean> {
    if (doc.status !== 'suspended') return doc;
    const active = await models.ModerationAction.findOne(
      { memberId: doc._id, kind: trusted({ $in: ['suspend', 'ban'] }), endedAt: null },
      'kind endsAt',
    )
      .sort({ createdAt: -1 })
      .lean<{ _id: string; kind: string; endsAt?: Date }>();
    if (active?.kind !== 'suspend' || !active.endsAt || active.endsAt > clock.now()) return doc;
    await models.ModerationAction.updateOne(
      { _id: active._id, endedAt: null },
      { $set: { endedAt: active.endsAt } },
    );
    await reinstate(doc._id);
    return (await models.User.findById(doc._id).lean<UserLean>()) ?? doc;
  }

  return {
    reinstate,

    /**
     * Map a verified token to the internal user, creating the account on first sign-in.
     * Concurrent first requests converge on one user via the unique (issuer, subject) index.
     */
    async resolve(token: VerifiedAccessToken): Promise<CurrentUser> {
      if (token.userId) {
        // Blinger's own session token: the subject is the internal ID; the account must exist.
        const own = await models.User.findById(token.userId).lean<UserLean>();
        if (!own) throw AppError.unauthenticated('The access token is invalid or has expired.');
        return toCurrentUser(await liftIfDue(own));
      }
      const filter = { providerIssuer: token.issuer, providerSubject: token.subject };
      const existing = await models.User.findOne(filter).lean<UserLean>();
      if (existing) return toCurrentUser(await liftIfDue(existing));
      await bans?.assertNotBanned(filter);
      try {
        const [created] = await models.User.create([{ ...filter, status: 'pending' }]);
        if (!created) throw new Error('user create returned nothing');
        return toCurrentUser(created.toObject());
      } catch (error) {
        if (!isDuplicateKey(error)) throw error;
        const winner = await models.User.findOne(filter).lean<UserLean>();
        if (!winner) throw error;
        return toCurrentUser(winner);
      }
    },

    async findById(userId: string): Promise<CurrentUser | null> {
      const doc = await models.User.findById(userId).lean<UserLean>();
      return doc ? toCurrentUser(doc) : null;
    },

    /**
     * Sign-in: find or create the account for a verified provider identity. Same race-safe pattern as
     * resolve(); the verified email is stored only as a restricted field.
     */
    async findOrCreateByIdentity(identity: VerifiedIdentity): Promise<CurrentUser> {
      const providerIssuer = identity.provider === 'email' ? 'email' : `oidc:${identity.provider}`;
      const filter = { providerIssuer, providerSubject: identity.subject };
      const existing = await models.User.findOne(filter).lean<UserLean>();
      if (existing) return toCurrentUser(await liftIfDue(existing));
      // A banned person's account was deleted (identity erased), so the check is on creating a new one.
      await bans?.assertNotBanned({ ...filter, verifiedEmail: identity.verifiedEmail ?? null });
      try {
        const [created] = await models.User.create([
          {
            ...filter,
            status: 'pending',
            ...(identity.verifiedEmail ? { verifiedEmail: identity.verifiedEmail } : {}),
          },
        ]);
        if (!created) throw new Error('user create returned nothing');
        return toCurrentUser(created.toObject());
      } catch (error) {
        if (!isDuplicateKey(error)) throw error;
        const winner = await models.User.findOne(filter).lean<UserLean>();
        if (!winner) throw error;
        return toCurrentUser(winner);
      }
    },

    async findByBillingId(billingId: string): Promise<CurrentUser | null> {
      const doc = await models.User.findOne({ billingId }).lean<UserLean>();
      return doc ? toCurrentUser(doc) : null;
    },

    /**
     * Disable the account immediately and queue durable deletion, atomically. Idempotent: a second
     * request while deletion is pending returns the same state.
     */
    async requestDeletion(userId: string): Promise<{ status: 'deleting'; requestedAt: Date }> {
      const now = clock.now();
      const session = await models.User.db.startSession();
      try {
        let requestedAt = now;
        await session.withTransaction(async () => {
          const updated = await models.User.findOneAndUpdate(
            { _id: userId, status: trusted({ $in: ['pending', 'active', 'suspended'] }) },
            { $set: { status: 'deleting', deletionRequestedAt: now } },
            { session, returnDocument: 'after' },
          ).lean<UserLean & { deletionRequestedAt?: Date }>();
          // Every refresh token ends now; outstanding access tokens are refused by authenticate().
          await models.RefreshSession.updateMany(
            { userId, revokedAt: null },
            { $set: { revokedAt: now } },
            { session },
          );
          // The member disappears from discovery and likes at once.
          await models.Profile.updateOne({ _id: userId }, { $set: { visible: false } }, { session });
          // Special category data goes at once, not when the deletion job runs.
          await models.SelfIdentification.deleteOne({ _id: userId }, { session });
          if (!updated) {
            const current = await models.User.findById(userId, null, { session }).lean<
              UserLean & { deletionRequestedAt?: Date }
            >();
            if (current?.status !== 'deleting') throw AppError.notFound();
            requestedAt = current.deletionRequestedAt ?? now;
            return;
          }
          await enqueue(
            models,
            { key: `user-delete:${userId}`, type: DELETE_USER_JOB, payload: { userId } },
            now,
            session,
          );
        });
        return { status: 'deleting', requestedAt };
      } finally {
        await session.endSession();
      }
    },

    /**
     * Deletion job. Removes personal usage data and tombstones the account: provider identity and email
     * are erased, so the same sign-in later creates a brand-new account. The billing ID and its minimal
     * subscription/billing records are retained, pseudonymous, for legal and accounting needs.
     */
    async processDeletion(userId: string): Promise<void> {
      const user = await models.User.findById(userId).lean<UserLean>();
      if (!user || user.status === 'deleted') return;
      if (user.status !== 'deleting') throw new Error('user is not pending deletion');
      await models.UsageOperation.deleteMany({ userId });
      await models.UsageCounter.deleteMany({ userId });
      await models.RefreshSession.deleteMany({ userId });
      await models.Profile.deleteOne({ _id: userId });
      await models.Agreement.deleteMany({ userId });
      await models.SelfIdentification.deleteOne({ _id: userId });
      await models.Consent.deleteMany({ userId });
      await models.Decision.deleteMany({ $or: [{ actorId: userId }, { targetId: userId }] });
      await models.Block.deleteMany({ $or: [{ blockerId: userId }, { blockedId: userId }] });
      await models.MatchLapse.deleteMany({ memberId: userId });
      await models.GhostingReview.deleteOne({ _id: userId });
      await models.PushDevice.deleteMany({ userId });
      await models.NotificationPrefs.deleteOne({ _id: userId });
      await models.PushThrottle.deleteMany({ userId });
      await models.ExportRequest.deleteOne({ _id: userId });
      const active = await models.Match.find(
        { $or: [{ userA: userId }, { userB: userId }], endedAt: null },
        '_id',
      ).lean<{ _id: string }[]>();
      const activeIds = active.map((m) => m._id);
      await models.IcebreakerResponse.deleteMany({
        $or: [{ memberId: userId }, { matchId: trusted({ $in: activeIds }) }],
      });
      await models.Message.deleteMany({
        $or: [{ senderId: userId }, { matchId: trusted({ $in: activeIds }) }],
      });
      await models.Match.updateMany(
        { $or: [{ userA: userId }, { userB: userId }], endedAt: null },
        { $set: { endedAt: clock.now(), endedReason: 'deleted' } },
      );
      // Reports stay for the safety retention period (docs/decisions.md).
      await models.User.updateOne(
        { _id: userId, status: 'deleting' },
        {
          $set: {
            status: 'deleted',
            deletedAt: clock.now(),
            providerSubject: `deleted:${userId}`,
            roles: [],
          },
          $unset: { verifiedEmail: 1, passwordHash: 1, adultEligibility: 1, ageAssurance: 1 },
        },
      );
    },
  };
}

export type UsersService = ReturnType<typeof createUsersService>;
