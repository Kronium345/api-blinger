import { createRemoteJWKSet, jwtVerify, type JWTVerifyGetKey } from 'jose';
import { ProviderError } from '../../integrations/provider-errors.js';
import type { IdentityProvider, SignInProvider, VerifiedIdentity } from './identity-provider.js';

/**
 * Verifies Sign in with Apple and Google ID tokens against the providers' published signing keys:
 * signature, issuer, audience (our bundle ID / OAuth client IDs) and expiry. Keys rotate by `kid`;
 * jose caches the key sets. Nothing from the token is trusted until this passes.
 */
export interface OidcProviderConfig {
  audiences: string[];
  /** Key resolver; defaults to the provider's public JWKS URL (tests pass a local key set). */
  keys?: JWTVerifyGetKey;
}

const ISSUERS: Record<SignInProvider, string[]> = {
  apple: ['https://appleid.apple.com'],
  google: ['https://accounts.google.com', 'accounts.google.com'],
};
const JWKS_URLS: Record<SignInProvider, string> = {
  apple: 'https://appleid.apple.com/auth/keys',
  google: 'https://www.googleapis.com/oauth2/v3/certs',
};

export function createOidcIdentityProvider(
  config: Partial<Record<SignInProvider, OidcProviderConfig>>,
  now: () => Date = () => new Date(),
): IdentityProvider {
  const resolvers: Partial<Record<SignInProvider, JWTVerifyGetKey>> = {};
  const keysFor = (provider: SignInProvider) => {
    const configured = config[provider];
    if (!configured) return undefined;
    resolvers[provider] ??=
      configured.keys ?? createRemoteJWKSet(new URL(JWKS_URLS[provider]), { timeoutDuration: 5_000 });
    return resolvers[provider];
  };

  return {
    async verifyIdToken(provider, idToken): Promise<VerifiedIdentity> {
      const configured = config[provider];
      const keys = keysFor(provider);
      if (!configured || !keys || configured.audiences.length === 0) {
        throw new ProviderError('identity', 'not_configured', `${provider} sign-in is not configured`, false);
      }
      let payload;
      try {
        ({ payload } = await jwtVerify(idToken, keys, {
          issuer: ISSUERS[provider],
          audience: configured.audiences,
          algorithms: ['RS256', 'ES256'],
          clockTolerance: 30,
          currentDate: now(),
          requiredClaims: ['sub', 'exp', 'iat'],
        }));
      } catch (error) {
        const code = (error as { code?: string }).code ?? '';
        // Key-set fetch problems are retryable outages; everything else is a rejected token.
        if (code === 'ERR_JWKS_TIMEOUT' || code === 'ERR_JOSE_GENERIC') {
          throw new ProviderError('identity', 'unavailable', `${provider} keys unavailable`);
        }
        throw new ProviderError('identity', 'rejected', 'ID token rejected');
      }
      if (typeof payload.sub !== 'string' || payload.sub.length === 0 || payload.sub.length > 255) {
        throw new ProviderError('identity', 'rejected', 'ID token rejected');
      }
      const emailVerified = payload.email_verified === true || payload.email_verified === 'true';
      return {
        provider,
        subject: payload.sub,
        verifiedEmail: emailVerified && typeof payload.email === 'string' ? payload.email : undefined,
      };
    },
  };
}

/** Real adapter where configured; FICTIONAL `mock:` tokens still accepted outside production. */
export function composeIdentityProviders(
  real: IdentityProvider,
  fallback: IdentityProvider | null,
): IdentityProvider {
  return {
    async verifyIdToken(provider, idToken) {
      if (fallback && idToken.startsWith('mock:')) return fallback.verifyIdToken(provider, idToken);
      return real.verifyIdToken(provider, idToken);
    },
  };
}
