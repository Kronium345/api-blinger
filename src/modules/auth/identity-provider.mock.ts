import { ProviderError } from '../../integrations/provider-errors.js';
import type { IdentityProvider, SignInProvider, VerifiedIdentity } from './identity-provider.js';

/**
 * FICTIONAL TEST FIXTURE. Accepts tokens of the form `mock:<provider>:<subject>` only.
 * Never wired in production (see src/container.ts).
 */
export function createMockIdentityProvider(): IdentityProvider {
  return {
    verifyIdToken(provider: SignInProvider, idToken: string): Promise<VerifiedIdentity> {
      const match = /^mock:(google|apple):([A-Za-z0-9_-]{1,64})$/.exec(idToken);
      if (match?.[1] !== provider || !match[2]) {
        return Promise.reject(new ProviderError('identity', 'rejected', 'ID token rejected'));
      }
      return Promise.resolve({
        provider,
        subject: `${provider}|${match[2]}`,
        verifiedEmail: `${match[2]}@example.test`,
      });
    },
  };
}
