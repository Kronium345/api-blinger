import { createLocalJWKSet, exportJWK, generateKeyPair, SignJWT } from 'jose';
import { beforeAll, describe, expect, it } from 'vitest';
import {
  createJwksAccessTokenVerifier,
  createMockAccessTokenVerifier,
} from '../../src/modules/auth/access-token.js';

const ISSUER = 'https://auth.fictional.test/';
const AUDIENCE = 'api-blinger-test';

let privateKey: Awaited<ReturnType<typeof generateKeyPair>>['privateKey'];
let otherKey: typeof privateKey;
let verifier: ReturnType<typeof createJwksAccessTokenVerifier>;

beforeAll(async () => {
  const pair = await generateKeyPair('ES256');
  privateKey = pair.privateKey;
  otherKey = (await generateKeyPair('ES256')).privateKey;
  const jwk = { ...(await exportJWK(pair.publicKey)), kid: 'k1', alg: 'ES256' };
  // Local key set: no network in unit tests.
  verifier = createJwksAccessTokenVerifier({
    issuer: ISSUER,
    audience: AUDIENCE,
    jwks: createLocalJWKSet({ keys: [jwk] }),
  });
});

function token(
  claims: Record<string, unknown> = {},
  key = privateKey,
  opts: { exp?: string; iss?: string; aud?: string } = {},
) {
  return new SignJWT({ ...claims })
    .setProtectedHeader({ alg: 'ES256', kid: 'k1' })
    .setSubject('fictional-subject-1')
    .setIssuer(opts.iss ?? ISSUER)
    .setAudience(opts.aud ?? AUDIENCE)
    .setIssuedAt()
    .setExpirationTime(opts.exp ?? '15m')
    .sign(key);
}

describe('JWKS access-token verifier', () => {
  it('accepts a valid token and returns subject and auth_time', async () => {
    const authTime = Math.floor(Date.now() / 1000) - 30;
    const result = await verifier.verify(await token({ auth_time: authTime }));
    expect(result).toEqual({
      issuer: ISSUER,
      subject: 'fictional-subject-1',
      authTime: new Date(authTime * 1000),
    });
  });

  it.each([
    ['wrong issuer', () => token({}, privateKey, { iss: 'https://evil.test/' })],
    ['wrong audience', () => token({}, privateKey, { aud: 'someone-else' })],
    ['expired', () => token({}, privateKey, { exp: '-1m' })],
    ['wrong signing key', () => token({}, otherKey)],
    ['garbage', () => Promise.resolve('not.a.jwt')],
  ])('rejects %s with a generic 401', async (_label, make) => {
    await expect(verifier.verify(await make())).rejects.toMatchObject({
      status: 401,
      code: 'UNAUTHENTICATED',
    });
  });

  it('rejects alg=none tokens', async () => {
    const header = Buffer.from(JSON.stringify({ alg: 'none' })).toString('base64url');
    const body = Buffer.from(
      JSON.stringify({ sub: 'x', iss: ISSUER, aud: AUDIENCE, exp: 9999999999 }),
    ).toString('base64url');
    await expect(verifier.verify(`${header}.${body}.`)).rejects.toMatchObject({ status: 401 });
  });
});

describe('mock access-token verifier', () => {
  it('accepts only mock tokens and marks :fresh sessions as recently authenticated', async () => {
    const now = new Date('2026-01-15T12:00:00Z');
    const mock = createMockAccessTokenVerifier(() => now);
    await expect(mock.verify('mock:fictional-ada')).resolves.toMatchObject({
      subject: 'fictional-ada',
      authTime: new Date(0),
    });
    await expect(mock.verify('mock:fictional-ada:fresh')).resolves.toMatchObject({ authTime: now });
    await expect(mock.verify('eyJhbGciOi.fake.jwt')).rejects.toMatchObject({ status: 401 });
  });
});
