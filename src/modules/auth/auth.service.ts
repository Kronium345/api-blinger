import { randomUUID } from 'node:crypto';
import { trusted } from 'mongoose';
import type { Models } from '../../database/models.js';
import { ProviderError } from '../../integrations/provider-errors.js';
import type { Clock } from '../../lib/clock.js';
import { AppError, ErrorCode } from '../../lib/errors.js';
import type { Logger } from '../../lib/logger.js';
import type { Mailer } from '../../lib/mailer/mailer.js';
import type { UsersService } from '../users/users.service.js';
import type { IdentityProvider, SignInProvider } from './identity-provider.js';
import {
  CODE_MAX_ATTEMPTS,
  CODE_TTL_MS,
  codeEmail,
  hashCode,
  hashEmail,
  newCode,
  normaliseEmail,
  sameSecret,
  SEND_LIMITS,
} from './email-sign-in.js';
import { hashRefreshToken, newRefreshToken, type SessionTokens } from './session-tokens.js';

export interface IssuedSession {
  accessToken: string;
  accessTokenExpiresAt: Date;
  refreshToken: string;
  refreshTokenExpiresAt: Date;
  userId: string;
}

interface RefreshLean {
  _id: string;
  userId: string;
  familyId: string;
  authTime: Date;
  expiresAt: Date;
  rotatedAt?: Date | null;
  revokedAt?: Date | null;
}

const invalidRefresh = () => AppError.unauthenticated('The session has ended. Please sign in again.');

/** Sign-in with a provider ID token, refresh rotation with reuse detection, and logout. */
export function createAuthService(deps: {
  models: Models;
  users: UsersService;
  identity: IdentityProvider;
  tokens: SessionTokens | null;
  refreshPepper: string | undefined;
  refreshTtlDays: number;
  clock: Clock;
  logger: Logger;
  /** Email sign-in: null when off (production without MAIL_TRANSPORT=smtp). */
  mailer: Mailer | null;
  review?: { email: string | undefined; code: string | undefined };
}) {
  const { models, users, identity, tokens, refreshPepper, clock, logger, mailer } = deps;
  const ttlMs = deps.refreshTtlDays * 24 * 60 * 60_000;

  const requireConfigured = () => {
    if (!tokens || !refreshPepper) throw AppError.unavailable('Sign-in is not available yet.');
    return { tokens, pepper: refreshPepper };
  };

  async function issue(userId: string, familyId: string, authTime: Date): Promise<IssuedSession> {
    const { tokens: signer, pepper } = requireConfigured();
    const now = clock.now();
    const refreshToken = newRefreshToken();
    const refreshTokenExpiresAt = new Date(now.getTime() + ttlMs);
    const [row] = await models.RefreshSession.create([
      {
        userId,
        familyId,
        tokenHash: hashRefreshToken(refreshToken, pepper),
        authTime,
        expiresAt: refreshTokenExpiresAt,
      },
    ]);
    const access = await signer.sign({ userId, authTime, sessionId: String(row?._id), now });
    return {
      accessToken: access.token,
      accessTokenExpiresAt: access.expiresAt,
      refreshToken,
      refreshTokenExpiresAt,
      userId,
    };
  }

  const disabledStates = new Set(['deleting', 'deleted', 'suspended']);
  const accountDisabled = () => new AppError(403, 'ACCOUNT_DISABLED', 'This account is not available.');
  const invalidCode = () =>
    new AppError(
      400,
      ErrorCode.INVALID_CODE,
      'That code is wrong or has expired. Check it, or ask for a new one.',
    );
  const isReview = (normalised: string) =>
    Boolean(deps.review?.email && deps.review.code && normaliseEmail(deps.review.email) === normalised);

  async function signInWithEmail(normalised: string, emailHash: string): Promise<IssuedSession> {
    const user = await users.findOrCreateByIdentity({
      provider: 'email',
      subject: emailHash,
      verifiedEmail: normalised,
    });
    if (disabledStates.has(user.status)) throw accountDisabled();
    return issue(user.id, randomUUID(), clock.now());
  }

  return {
    /**
     * POST /auth/email/start. Always resolves the same way whether or not the address has an account,
     * and silently sends nothing past the per-address limits (no enumeration, no mail bombing).
     */
    async startEmail(email: string): Promise<void> {
      const { pepper } = requireConfigured();
      const normalised = normaliseEmail(email);
      if (isReview(normalised)) return;
      if (!mailer) throw AppError.featureDisabled('Email sign-in is not available yet.');
      const emailHash = hashEmail(pepper, normalised);
      const now = clock.now();
      for (const limit of SEND_LIMITS) {
        const recent = await models.EmailSend.countDocuments({
          emailHash,
          sentAt: trusted({ $gt: new Date(now.getTime() - limit.windowMs) }),
        });
        if (recent >= limit.max) {
          logger.warn({ emailHash: emailHash.slice(0, 12) }, 'Email code limit reached; nothing sent');
          return;
        }
      }
      const code = newCode();
      await models.EmailCode.findOneAndUpdate(
        { emailHash },
        {
          $set: {
            codeHash: hashCode(pepper, emailHash, code),
            attempts: 0,
            expiresAt: new Date(now.getTime() + CODE_TTL_MS),
          },
        },
        { upsert: true },
      );
      await models.EmailSend.create([{ emailHash, sentAt: now }]);
      try {
        await mailer.send({ to: normalised, ...codeEmail(code) });
      } catch (error) {
        logger.error({ err: error instanceof Error ? error.message : 'unknown' }, 'Sign-in email failed');
        await models.EmailCode.deleteOne({ emailHash });
        throw AppError.unavailable('We couldn’t send the email. Please try again in a moment.', 30);
      }
    },

    /** POST /auth/email/verify. Single use; 5 wrong tries ends the code. */
    async verifyEmail(email: string, code: string): Promise<IssuedSession> {
      const { pepper } = requireConfigured();
      const normalised = normaliseEmail(email);
      const emailHash = hashEmail(pepper, normalised);
      if (isReview(normalised) && deps.review?.code && sameSecret(code, deps.review.code)) {
        return signInWithEmail(normalised, emailHash);
      }
      const now = clock.now();
      const pending = await models.EmailCode.findOne({
        emailHash,
        expiresAt: trusted({ $gt: now }),
      }).lean<{ codeHash: string; attempts: number }>();
      if (!pending) throw invalidCode();
      if (!sameSecret(hashCode(pepper, emailHash, code), pending.codeHash)) {
        const after = await models.EmailCode.findOneAndUpdate(
          { emailHash },
          { $inc: { attempts: 1 } },
          { returnDocument: 'after' },
        ).lean<{ attempts: number }>();
        if (!after || after.attempts >= CODE_MAX_ATTEMPTS) {
          await models.EmailCode.deleteOne({ emailHash });
          throw new AppError(429, ErrorCode.CODE_ATTEMPTS, 'Too many wrong tries. Ask for a new code.');
        }
        throw invalidCode();
      }
      // Claim it atomically: two requests with the right code can't both sign in.
      const claimed = await models.EmailCode.findOneAndDelete({ emailHash, codeHash: pending.codeHash });
      if (!claimed) throw invalidCode();
      return signInWithEmail(normalised, emailHash);
    },

    async signIn(provider: SignInProvider, idToken: string): Promise<IssuedSession> {
      requireConfigured();
      let verified;
      try {
        verified = await identity.verifyIdToken(provider, idToken);
      } catch (error) {
        if (error instanceof ProviderError && error.kind === 'unavailable') {
          throw AppError.unavailable('Sign-in is temporarily unavailable.', 30);
        }
        if (error instanceof ProviderError && error.kind === 'not_configured') {
          throw AppError.unavailable('This sign-in method is not available yet.');
        }
        throw AppError.unauthenticated('That sign-in could not be verified.');
      }
      const user = await users.findOrCreateByIdentity(verified);
      if (disabledStates.has(user.status)) throw accountDisabled();
      return issue(user.id, randomUUID(), clock.now());
    },

    async refresh(refreshToken: string): Promise<IssuedSession> {
      const { pepper } = requireConfigured();
      const now = clock.now();
      const tokenHash = hashRefreshToken(refreshToken, pepper);
      // Atomically claim the token: only one concurrent refresh can rotate it.
      const claimed = await models.RefreshSession.findOneAndUpdate(
        { tokenHash, rotatedAt: null, revokedAt: null, expiresAt: trusted({ $gt: now }) },
        { $set: { rotatedAt: now } },
        { returnDocument: 'after' },
      ).lean<RefreshLean>();

      if (!claimed) {
        const known = await models.RefreshSession.findOne({ tokenHash }).lean<RefreshLean>();
        if (known?.rotatedAt && !known.revokedAt) {
          // A rotated token came back: someone else holds a copy. End every session in the family.
          await models.RefreshSession.updateMany(
            { familyId: known.familyId, revokedAt: null },
            { $set: { revokedAt: now } },
          );
          logger.warn({ familyId: known.familyId }, 'Refresh token reuse detected; session family revoked');
        }
        throw invalidRefresh();
      }

      const user = await users.findById(claimed.userId);
      if (!user || user.status === 'deleting' || user.status === 'deleted' || user.status === 'suspended') {
        await models.RefreshSession.updateMany({ familyId: claimed.familyId }, { $set: { revokedAt: now } });
        throw invalidRefresh();
      }
      return issue(claimed.userId, claimed.familyId, claimed.authTime);
    },

    /** Ends the session family of this refresh token. Unknown tokens succeed silently (no oracle). */
    async logout(refreshToken: string): Promise<void> {
      const { pepper } = requireConfigured();
      const row = await models.RefreshSession.findOne({
        tokenHash: hashRefreshToken(refreshToken, pepper),
      }).lean<RefreshLean>();
      if (row) {
        await models.RefreshSession.updateMany(
          { familyId: row.familyId, revokedAt: null },
          { $set: { revokedAt: clock.now() } },
        );
      }
    },

    /** Deletion and suspension end every session of the user. */
    async revokeAll(userId: string): Promise<void> {
      await models.RefreshSession.updateMany(
        { userId, revokedAt: null },
        { $set: { revokedAt: clock.now() } },
      );
    },
  };
}

export type AuthService = ReturnType<typeof createAuthService>;
