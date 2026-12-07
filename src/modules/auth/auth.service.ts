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
  alreadyRegisteredEmail,
  BCRYPT_COST,
  checkPassword,
  CODE_MAX_ATTEMPTS,
  CODE_TTL_MS,
  codeEmail,
  FAILURE_LIMIT,
  hashCode,
  hashEmail,
  hashPassword,
  newCode,
  normaliseEmail,
  sameSecret,
  SEND_LIMITS,
  type CodePurpose,
} from './email-sign-in.js';
import { hashRefreshToken, newRefreshToken, type SessionTokens } from './session-tokens.js';
import type { BanList } from '../moderation/ban-list.js';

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
  /** Account emails (sign-up codes, resets): null when off (production without Gmail settings). */
  mailer: Mailer | null;
  review?: { email: string | undefined; password: string | undefined };
  /** bcrypt cost; tests lower it for speed. */
  bcryptCost?: number;
  /** Plan 14: a banned address gets ACCOUNT_DISABLED at sign-in, not "wrong password". */
  bans?: BanList;
}) {
  const { models, users, identity, tokens, refreshPepper, clock, logger, mailer } = deps;
  const bcryptCost = deps.bcryptCost ?? BCRYPT_COST;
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

  // Suspended members can sign in (plan 14): they only reach their account and the moderation screen.
  const disabledStates = new Set(['deleting', 'deleted']);
  const accountDisabled = () => new AppError(403, 'ACCOUNT_DISABLED', 'This account is not available.');
  const invalidCode = () =>
    new AppError(
      400,
      ErrorCode.INVALID_CODE,
      'That code is wrong or has expired. Check it, or ask for a new one.',
    );
  const isReview = (normalised: string) =>
    Boolean(deps.review?.email && deps.review.password && normaliseEmail(deps.review.email) === normalised);
  const invalidCredentials = () =>
    new AppError(401, ErrorCode.INVALID_CREDENTIALS, 'Wrong email or password.');

  async function signInWithEmail(normalised: string, emailHash: string): Promise<IssuedSession> {
    const user = await users.findOrCreateByIdentity({
      provider: 'email',
      subject: emailHash,
      verifiedEmail: normalised,
    });
    if (disabledStates.has(user.status)) throw accountDisabled();
    return issue(user.id, randomUUID(), clock.now());
  }

  /** The email account for this address, with its password hash (null if none). */
  function findEmailAccount(emailHash: string) {
    return models.User.findOne({ providerIssuer: 'email', providerSubject: emailHash })
      .select('+passwordHash status')
      .lean<{ _id: string; status: string; passwordHash?: string | null }>();
  }

  /** True if this address may get another email now (per-address limits; past them, silently nothing). */
  async function maySend(emailHash: string, now: Date): Promise<boolean> {
    for (const limit of SEND_LIMITS) {
      const recent = await models.EmailSend.countDocuments({
        emailHash,
        sentAt: trusted({ $gt: new Date(now.getTime() - limit.windowMs) }),
      });
      if (recent >= limit.max) {
        logger.warn({ emailHash: emailHash.slice(0, 12) }, 'Email limit reached; nothing sent');
        return false;
      }
    }
    return true;
  }

  async function deliver(to: string, message: { subject: string; text: string; html: string }) {
    if (!mailer) throw AppError.featureDisabled('Email sign-in is not available yet.');
    try {
      await mailer.send({ to, ...message });
    } catch (error) {
      logger.error({ err: error instanceof Error ? error.message : 'unknown' }, 'Account email failed');
      throw AppError.unavailable('We couldn’t send the email. Please try again in a moment.', 30);
    }
  }

  /** Stores a new code (replacing any other for this address) and emails it. */
  async function sendCode(
    normalised: string,
    emailHash: string,
    purpose: CodePurpose,
    pendingPasswordHash?: string,
  ) {
    const { pepper } = requireConfigured();
    const now = clock.now();
    if (!(await maySend(emailHash, now))) return;
    const code = newCode();
    await models.EmailCode.findOneAndUpdate(
      { emailHash },
      {
        $set: {
          purpose,
          codeHash: hashCode(pepper, emailHash, code),
          attempts: 0,
          expiresAt: new Date(now.getTime() + CODE_TTL_MS),
          ...(pendingPasswordHash ? { pendingPasswordHash } : {}),
        },
        ...(pendingPasswordHash ? {} : { $unset: { pendingPasswordHash: 1 } }),
      },
      { upsert: true },
    );
    await models.EmailSend.create([{ emailHash, sentAt: now }]);
    try {
      await deliver(normalised, codeEmail(purpose, code));
    } catch (error) {
      await models.EmailCode.deleteOne({ emailHash });
      throw error;
    }
  }

  /** Checks and claims a code (single use; 5 wrong tries end it). Returns the pending password hash. */
  async function claimCode(emailHash: string, purpose: CodePurpose, code: string) {
    const { pepper } = requireConfigured();
    const pending = await models.EmailCode.findOne({
      emailHash,
      purpose,
      expiresAt: trusted({ $gt: clock.now() }),
    }).lean<{ codeHash: string }>();
    if (!pending) throw invalidCode();
    if (!sameSecret(hashCode(pepper, emailHash, code), pending.codeHash)) {
      const after = await models.EmailCode.findOneAndUpdate(
        { emailHash, purpose },
        { $inc: { attempts: 1 } },
        { returnDocument: 'after' },
      ).lean<{ attempts: number }>();
      if (!after || after.attempts >= CODE_MAX_ATTEMPTS) {
        await models.EmailCode.deleteOne({ emailHash });
        throw new AppError(429, ErrorCode.CODE_ATTEMPTS, 'Too many wrong tries. Ask for a new code.');
      }
      throw invalidCode();
    }
    // Claimed atomically: two requests with the right code can't both succeed.
    const claimed = await models.EmailCode.findOneAndDelete({ emailHash, codeHash: pending.codeHash })
      .select('+pendingPasswordHash')
      .lean<{ pendingPasswordHash?: string | null }>();
    if (!claimed) throw invalidCode();
    return claimed.pendingPasswordHash ?? null;
  }

  async function tooManyFailures(emailHash: string): Promise<boolean> {
    const since = new Date(clock.now().getTime() - FAILURE_LIMIT.windowMs);
    const count = await models.EmailFailure.countDocuments({ emailHash, at: trusted({ $gt: since }) });
    return count >= FAILURE_LIMIT.max;
  }

  return {
    /**
     * POST /auth/email/signup. Always resolves the same way: a code for a new address, or an
     * "you already have an account" email for an existing one. The account is created on confirm.
     */
    async signUp(email: string, password: string): Promise<void> {
      const { pepper } = requireConfigured();
      const normalised = normaliseEmail(email);
      if (isReview(normalised)) return;
      if (!mailer) throw AppError.featureDisabled('Email sign-in is not available yet.');
      const emailHash = hashEmail(pepper, normalised);
      if (await findEmailAccount(emailHash)) {
        if (await maySend(emailHash, clock.now())) {
          await models.EmailSend.create([{ emailHash, sentAt: clock.now() }]);
          await deliver(normalised, alreadyRegisteredEmail());
        }
        return;
      }
      await sendCode(normalised, emailHash, 'signup', await hashPassword(password, bcryptCost));
    },

    /** POST /auth/email/signup/confirm. Creates the account with the chosen password. */
    async confirmSignUp(email: string, code: string): Promise<IssuedSession> {
      const { pepper } = requireConfigured();
      const normalised = normaliseEmail(email);
      const emailHash = hashEmail(pepper, normalised);
      const passwordHash = await claimCode(emailHash, 'signup', code);
      if (!passwordHash || (await findEmailAccount(emailHash))) throw invalidCode();
      const user = await users.findOrCreateByIdentity({
        provider: 'email',
        subject: emailHash,
        verifiedEmail: normalised,
      });
      await models.User.updateOne({ _id: user.id }, { $set: { passwordHash } });
      return issue(user.id, randomUUID(), clock.now());
    },

    /** POST /auth/email/signin. The same error for a wrong password and an unknown address. */
    async signInWithPassword(email: string, password: string): Promise<IssuedSession> {
      const { pepper } = requireConfigured();
      const normalised = normaliseEmail(email);
      const emailHash = hashEmail(pepper, normalised);
      if (isReview(normalised) && deps.review?.password && sameSecret(password, deps.review.password)) {
        return signInWithEmail(normalised, emailHash);
      }
      if (await tooManyFailures(emailHash)) {
        throw new AppError(
          429,
          ErrorCode.TOO_MANY_ATTEMPTS,
          'Too many wrong passwords. Wait 15 minutes, or reset your password.',
        );
      }
      const account = await findEmailAccount(emailHash);
      // A finalised ban deleted the account, so only the ban list still knows the address.
      if (
        !account &&
        (await deps.bans?.isBanned({
          providerIssuer: 'email',
          providerSubject: emailHash,
          verifiedEmail: normalised,
        }))
      ) {
        throw accountDisabled();
      }
      if (!(await checkPassword(password, account?.passwordHash)) || !account) {
        await models.EmailFailure.create([{ emailHash, at: clock.now() }]);
        throw invalidCredentials();
      }
      if (disabledStates.has(account.status)) throw accountDisabled();
      await models.EmailFailure.deleteMany({ emailHash });
      return issue(account._id, randomUUID(), clock.now());
    },

    /** POST /auth/email/forgot. Always 202; a code only for an existing email account. */
    async forgotPassword(email: string): Promise<void> {
      const { pepper } = requireConfigured();
      const normalised = normaliseEmail(email);
      if (isReview(normalised)) return;
      if (!mailer) throw AppError.featureDisabled('Email sign-in is not available yet.');
      const emailHash = hashEmail(pepper, normalised);
      const account = await findEmailAccount(emailHash);
      if (!account || disabledStates.has(account.status)) return;
      await sendCode(normalised, emailHash, 'reset');
    },

    /** POST /auth/email/reset. Sets the new password, ends every other session, signs in. */
    async resetPassword(email: string, code: string, password: string): Promise<IssuedSession> {
      const { pepper } = requireConfigured();
      const normalised = normaliseEmail(email);
      const emailHash = hashEmail(pepper, normalised);
      await claimCode(emailHash, 'reset', code);
      const account = await findEmailAccount(emailHash);
      if (!account) throw invalidCode();
      if (disabledStates.has(account.status)) throw accountDisabled();
      const now = clock.now();
      await models.User.updateOne(
        { _id: account._id },
        { $set: { passwordHash: await hashPassword(password, bcryptCost) } },
      );
      await models.RefreshSession.updateMany(
        { userId: account._id, revokedAt: null },
        { $set: { revokedAt: now } },
      );
      await models.EmailFailure.deleteMany({ emailHash });
      return issue(account._id, randomUUID(), now);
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
      if (!user || user.status === 'deleting' || user.status === 'deleted') {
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
