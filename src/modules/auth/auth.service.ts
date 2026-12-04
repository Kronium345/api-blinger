import { randomUUID } from 'node:crypto';
import { trusted } from 'mongoose';
import type { Models } from '../../database/models.js';
import { ProviderError } from '../../integrations/provider-errors.js';
import type { Clock } from '../../lib/clock.js';
import { AppError } from '../../lib/errors.js';
import type { Logger } from '../../lib/logger.js';
import type { UsersService } from '../users/users.service.js';
import type { IdentityProvider, SignInProvider } from './identity-provider.js';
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
}) {
  const { models, users, identity, tokens, refreshPepper, clock, logger } = deps;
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

  return {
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
      if (user.status === 'deleting' || user.status === 'deleted' || user.status === 'suspended') {
        throw new AppError(403, 'ACCOUNT_DISABLED', 'This account is not available.');
      }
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
