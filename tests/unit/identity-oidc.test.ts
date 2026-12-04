import { createLocalJWKSet, exportJWK, generateKeyPair, SignJWT } from 'jose';
import { beforeAll, describe, expect, it } from 'vitest';
import { createOidcIdentityProvider } from '../../src/modules/auth/identity-provider.oidc.js';
import { createSessionTokens } from '../../src/modules/auth/session-tokens.js';

/** FICTIONAL keys and subjects generated per run; nothing here talks to Apple or Google. */
const NOW = new Date('2026-01-15T12:00:00Z');
const iat = Math.floor(NOW.getTime() / 1000);
let privateKey: Awaited<ReturnType<typeof generateKeyPair>>['privateKey'];
let keys: ReturnType<typeof createLocalJWKSet>;

beforeAll(async () => {
  const pair = await generateKeyPair('RS256');
  privateKey = pair.privateKey;
  const jwk = { ...(await exportJWK(pair.publicKey)), kid: 'k1', alg: 'RS256' };
  keys = createLocalJWKSet({ keys: [jwk] });
});

const sign = (claims: Record<string, unknown>, opts: { iss?: string; aud?: string; exp?: number } = {}) =>
  new SignJWT(claims)
    .setProtectedHeader({ alg: 'RS256', kid: 'k1' })
    .setIssuer(opts.iss ?? 'https://appleid.apple.com')
    .setAudience(opts.aud ?? 'com.kronium.blinger')
    .setSubject('fictional-apple-subject')
    .setIssuedAt(iat)
    .setExpirationTime(opts.exp ?? iat + 600)
    .sign(privateKey);

const provider = () =>
  createOidcIdentityProvider(
    {
      apple: { audiences: ['com.kronium.blinger'], keys },
      google: { audiences: ['web-client.apps.test'], keys },
    },
    () => NOW,
  );

describe('Apple and Google ID tokens', () => {
  it('accepts a valid Apple token and keeps only a verified email', async () => {
    const result = await provider().verifyIdToken(
      'apple',
      await sign({ email: 'a@example.test', email_verified: 'true' }),
    );
    expect(result).toEqual({
      provider: 'apple',
      subject: 'fictional-apple-subject',
      verifiedEmail: 'a@example.test',
    });
    const unverified = await provider().verifyIdToken('apple', await sign({ email: 'a@example.test' }));
    expect(unverified.verifiedEmail).toBeUndefined();
  });

  it('accepts Google tokens issued for the web client ID', async () => {
    const token = await sign({}, { iss: 'https://accounts.google.com', aud: 'web-client.apps.test' });
    await expect(provider().verifyIdToken('google', token)).resolves.toMatchObject({ provider: 'google' });
  });

  it.each([
    ['wrong audience', { aud: 'com.someone.else' }],
    ['wrong issuer', { iss: 'https://evil.example.test' }],
    ['expired', { exp: iat - 120 }],
  ])('rejects a token with the %s', async (_name, opts) => {
    await expect(provider().verifyIdToken('apple', await sign({}, opts))).rejects.toMatchObject({
      kind: 'rejected',
    });
  });

  it('rejects an Apple token presented as Google, and garbage', async () => {
    await expect(provider().verifyIdToken('google', await sign({}))).rejects.toMatchObject({
      kind: 'rejected',
    });
    await expect(provider().verifyIdToken('apple', 'not.a.jwt')).rejects.toMatchObject({ kind: 'rejected' });
  });

  it('reports an unconfigured provider as not configured', async () => {
    const appleOnly = createOidcIdentityProvider(
      { apple: { audiences: ['com.kronium.blinger'], keys } },
      () => NOW,
    );
    await expect(appleOnly.verifyIdToken('google', await sign({}))).rejects.toMatchObject({
      kind: 'not_configured',
    });
  });
});

describe('Blinger session tokens', () => {
  const tokens = createSessionTokens({
    secret: 'FICTIONAL-secret-0123456789abcdef0123',
    issuer: 'https://api.test',
    audience: 'blinger-app',
    ttlSeconds: 900,
  });

  it('round-trips user ID and auth_time', async () => {
    const authTime = new Date('2026-01-15T11:55:00Z');
    const { token, expiresAt } = await tokens.sign({ userId: 'user-1', authTime, sessionId: 's1', now: NOW });
    expect(expiresAt.toISOString()).toBe('2026-01-15T12:15:00.000Z');
    const verified = await tokens.verifier(() => NOW).verify(token);
    expect(verified).toMatchObject({ userId: 'user-1', subject: 'user-1', authTime });
  });

  it('rejects expired, tampered and foreign-secret tokens', async () => {
    const { token } = await tokens.sign({ userId: 'user-1', authTime: NOW, sessionId: 's1', now: NOW });
    await expect(tokens.verifier(() => new Date('2026-01-15T12:20:00Z')).verify(token)).rejects.toMatchObject(
      { status: 401 },
    );
    await expect(tokens.verifier(() => NOW).verify(`${token.slice(0, -2)}xx`)).rejects.toMatchObject({
      status: 401,
    });
    const other = createSessionTokens({
      secret: 'FICTIONAL-other-0123456789abcdef01234',
      issuer: 'https://api.test',
      audience: 'blinger-app',
      ttlSeconds: 900,
    });
    await expect(other.verifier(() => NOW).verify(token)).rejects.toMatchObject({ status: 401 });
  });
});
