import { notConfigured } from '../../integrations/provider-errors.js';

/**
 * Identity provider port. The managed identity provider is not yet chosen (see docs/decisions.md);
 * the mobile app currently signs in with Google/Apple and sends the provider ID token.
 * Implementations must verify signature, issuer, audience, expiry and key rotation server-side.
 */
export type SignInProvider = 'google' | 'apple';

export interface VerifiedIdentity {
  /** `email` comes from a verified email code (auth.service), not from an ID token. */
  provider: SignInProvider | 'email';
  /** Stable provider subject. Mapped to an internal user UUID; never used as a billing ID. */
  subject: string;
  /** Only present when the provider asserts it as verified. Restricted field. */
  verifiedEmail: string | undefined;
}

export interface IdentityProvider {
  verifyIdToken(provider: SignInProvider, idToken: string): Promise<VerifiedIdentity>;
}

/** Production default until a real provider is wired: fails closed. */
export const disabledIdentityProvider: IdentityProvider = {
  verifyIdToken: () => Promise.reject(notConfigured('identity')),
};
