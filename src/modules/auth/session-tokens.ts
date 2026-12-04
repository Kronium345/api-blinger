import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { jwtVerify, SignJWT } from 'jose';
import { AppError } from '../../lib/errors.js';
import type { AccessTokenVerifier } from './access-token.js';

/**
 * Blinger's own access tokens: HS256 JWTs signed with ACCESS_TOKEN_SECRET. Only this API signs and
 * verifies them, so a shared secret is enough (no JWKS to publish). `sub` is the internal user ID,
 * `auth_time` the last real sign-in (refreshes keep it, so sensitive actions still need re-auth).
 */
export interface SessionTokenOptions {
  secret: string;
  issuer: string;
  audience: string;
  ttlSeconds: number;
}

export function createSessionTokens(options: SessionTokenOptions) {
  const key = new TextEncoder().encode(options.secret);

  return {
    async sign(input: { userId: string; authTime: Date; sessionId: string; now: Date }) {
      const iat = Math.floor(input.now.getTime() / 1000);
      const exp = iat + options.ttlSeconds;
      const token = await new SignJWT({
        auth_time: Math.floor(input.authTime.getTime() / 1000),
        sid: input.sessionId,
      })
        .setProtectedHeader({ alg: 'HS256', typ: 'JWT' })
        .setIssuer(options.issuer)
        .setAudience(options.audience)
        .setSubject(input.userId)
        .setIssuedAt(iat)
        .setExpirationTime(exp)
        .sign(key);
      return { token, expiresAt: new Date(exp * 1000) };
    },

    /** Verifier for the authenticate middleware. Never says why a token failed. */
    verifier(now: () => Date = () => new Date()): AccessTokenVerifier {
      return {
        async verify(token) {
          try {
            const { payload } = await jwtVerify(token, key, {
              issuer: options.issuer,
              audience: options.audience,
              algorithms: ['HS256'],
              clockTolerance: 5,
              currentDate: now(),
              requiredClaims: ['sub', 'exp', 'auth_time'],
            });
            if (!payload.sub || payload.sub.length > 64) throw new Error('bad subject');
            return {
              issuer: options.issuer,
              subject: payload.sub,
              userId: payload.sub,
              authTime:
                typeof payload.auth_time === 'number' ? new Date(payload.auth_time * 1000) : undefined,
            };
          } catch {
            throw AppError.unauthenticated('The access token is invalid or has expired.');
          }
        },
      };
    },
  };
}

export type SessionTokens = ReturnType<typeof createSessionTokens>;

/** Opaque refresh token: 32 random bytes, stored only as an HMAC with the server pepper. */
export function newRefreshToken(): string {
  return randomBytes(32).toString('base64url');
}

export function hashRefreshToken(token: string, pepper: string): string {
  return createHmac('sha256', pepper).update(token).digest('hex');
}

export function sameHash(a: string, b: string): boolean {
  const x = Buffer.from(a, 'hex');
  const y = Buffer.from(b, 'hex');
  return x.length === y.length && timingSafeEqual(x, y);
}

/**
 * Tries Blinger's own tokens first (anything shaped like a JWT), then the fallback verifier
 * (a configured external issuer, or the FICTIONAL `mock:` verifier outside production).
 */
export function composeVerifiers(
  own: AccessTokenVerifier,
  fallback: AccessTokenVerifier,
): AccessTokenVerifier {
  return {
    verify(token) {
      return token.split('.').length === 3
        ? own.verify(token).catch(() => fallback.verify(token))
        : fallback.verify(token);
    },
  };
}
