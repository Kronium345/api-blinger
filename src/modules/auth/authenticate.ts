import type { RequestHandler, Response } from 'express';
import { AppError, ErrorCode } from '../../lib/errors.js';
import type { CurrentUser, UsersService } from '../users/users.service.js';
import type { AccessTokenVerifier } from './access-token.js';

export interface Actor {
  user: CurrentUser;
  authTime: Date | undefined;
}

export interface AuthenticateOptions {
  /** Suspended accounts may still read their own account and delete it. Default false. */
  allowSuspended?: boolean;
}

/**
 * Bearer-token authentication. The actor is derived only from the verified token; no route trusts a
 * user ID, billing ID, role or premium flag sent by the client.
 */
export function authenticate(
  deps: { verifier: AccessTokenVerifier; users: UsersService },
  options: AuthenticateOptions = {},
): RequestHandler {
  return async (req, res, next) => {
    const header = req.get('authorization') ?? '';
    const match = /^Bearer ([A-Za-z0-9._~+/=:-]{1,4096})$/.exec(header);
    if (!match?.[1]) throw AppError.unauthenticated();

    const token = await deps.verifier.verify(match[1]);
    const user = await deps.users.resolve(token);

    if (user.status === 'deleting' || user.status === 'deleted') {
      throw new AppError(403, ErrorCode.ACCOUNT_DISABLED, 'This account has been deleted.');
    }
    if (user.status === 'suspended' && !options.allowSuspended) {
      throw new AppError(403, ErrorCode.ACCOUNT_DISABLED, 'This account is suspended.');
    }
    res.locals.actor = { user, authTime: token.authTime } satisfies Actor;
    next();
  };
}

/** For features that need a finished profile (discovery, likes): 409 PROFILE_REQUIRED until onboarding is done. */
export const requireActive: RequestHandler = (_req, res, next) => {
  if (getActor(res).user.status !== 'active') {
    throw new AppError(409, ErrorCode.PROFILE_REQUIRED, 'Finish setting up your profile first.');
  }
  next();
};

export function getActor(res: Response): Actor {
  const actor = res.locals.actor as Actor | undefined;
  if (!actor) throw AppError.unauthenticated();
  return actor;
}

/** Sensitive actions (deletion, export) require a recent sign-in, not just a valid token. */
export function requireRecentAuth(res: Response, now: Date, maxAgeMs = 10 * 60_000): void {
  const { authTime } = getActor(res);
  if (!authTime || now.getTime() - authTime.getTime() > maxAgeMs) {
    throw new AppError(401, ErrorCode.REAUTH_REQUIRED, 'Please sign in again to confirm this action.');
  }
}
