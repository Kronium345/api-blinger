import { createRemoteJWKSet, jwtVerify, type JWTVerifyGetKey } from 'jose';
import { AppError } from '../../lib/errors.js';
import { notConfigured } from '../../integrations/provider-errors.js';

/**
 * Access-token port. The API trusts only tokens it verifies itself: signature, issuer, audience and
 * expiry, with keys from the provider's JWKS (rotation handled by key ID). The managed identity provider
 * is not chosen yet; any OIDC-style provider that issues JWTs with a JWKS endpoint fits.
 */
export interface VerifiedAccessToken {
  issuer: string;
  subject: string;
  /** When the user last actively authenticated (OIDC `auth_time`), for re-auth checks. */
  authTime: Date | undefined;
  /** Set only for Blinger's own session tokens, whose subject is the internal user ID. */
  userId?: string;
}

export interface AccessTokenVerifier {
  /** Throws AppError 401 for any invalid, expired or unverifiable token. */
  verify(token: string): Promise<VerifiedAccessToken>;
}

export interface JwksVerifierOptions {
  issuer: string;
  audience: string;
  /** Remote JWKS URL, or a key-resolver (tests use a local key set; no network). */
  jwks: URL | JWTVerifyGetKey;
  clockToleranceSeconds?: number;
}

export function createJwksAccessTokenVerifier(options: JwksVerifierOptions): AccessTokenVerifier {
  const getKey: JWTVerifyGetKey =
    options.jwks instanceof URL
      ? createRemoteJWKSet(options.jwks, { timeoutDuration: 5_000, cooldownDuration: 30_000 })
      : options.jwks;

  return {
    async verify(token) {
      try {
        const { payload } = await jwtVerify(token, getKey, {
          issuer: options.issuer,
          audience: options.audience,
          algorithms: ['RS256', 'ES256', 'EdDSA'],
          clockTolerance: options.clockToleranceSeconds ?? 5,
          requiredClaims: ['sub', 'exp'],
        });
        if (!payload.sub || payload.sub.length > 255) throw new Error('bad subject');
        return {
          issuer: options.issuer,
          subject: payload.sub,
          authTime: typeof payload.auth_time === 'number' ? new Date(payload.auth_time * 1000) : undefined,
        };
      } catch {
        // Never echo why: token internals are not the client's business and help attackers.
        throw AppError.unauthenticated('The access token is invalid or has expired.');
      }
    },
  };
}

/**
 * FICTIONAL TEST FIXTURE. Accepts `mock:<subject>` (and `mock:<subject>:fresh` for a just-authenticated
 * session). Wired only outside production (src/container.ts).
 */
export function createMockAccessTokenVerifier(now: () => Date = () => new Date()): AccessTokenVerifier {
  return {
    verify(token) {
      const match = /^mock:([A-Za-z0-9_-]{1,64})(:fresh)?$/.exec(token);
      if (!match?.[1])
        return Promise.reject(AppError.unauthenticated('The access token is invalid or has expired.'));
      return Promise.resolve({
        issuer: 'mock-issuer',
        subject: match[1],
        authTime: match[2] ? now() : new Date(0),
      });
    },
  };
}

/** Production default until an identity provider is configured: every request is refused. */
export const disabledAccessTokenVerifier: AccessTokenVerifier = {
  verify: () => {
    void notConfigured('identity');
    return Promise.reject(AppError.unavailable('Sign-in is not available yet.'));
  },
};
