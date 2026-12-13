import { describe, expect, it } from 'vitest';
import { loadConfig } from '../../src/config/index.js';
import {
  alreadyRegisteredEmail,
  checkPassword,
  codeEmail,
  hashCode,
  hashPassword,
  hashEmail,
  newCode,
  normaliseEmail,
} from '../../src/modules/auth/email-sign-in.js';
import { AGE_ASSURANCE_PROD } from '../helpers/test-app.js';

const PEPPER = 'pepper-that-is-long-enough-for-tests-0123456789';

describe('email sign-in helpers', () => {
  it('normalises case and spaces but keeps dots and plus tags', () => {
    expect(normaliseEmail('  Ada.Test+x@Example.COM ')).toBe('ada.test+x@example.com');
  });

  it('hashes addresses and codes with the pepper, never storing either', () => {
    const a = hashEmail(PEPPER, 'ada@example.com');
    expect(a).not.toContain('ada');
    expect(hashEmail(PEPPER, 'ada@example.com')).toBe(a);
    expect(hashEmail('another-pepper-another-pepper-another', 'ada@example.com')).not.toBe(a);
    expect(hashCode(PEPPER, a, '123456')).not.toBe(hashCode(PEPPER, a, '123457'));
  });

  it('makes 6-digit codes, zero-padded', () => {
    for (let i = 0; i < 200; i++) expect(newCode()).toMatch(/^\d{6}$/);
  });

  it('the emails carry the code and nothing personal', () => {
    const mail = codeEmail('signup', '042137');
    expect(mail.text).toContain('042137');
    expect(mail.html).not.toMatch(/<img|https?:\/\//);
    expect(codeEmail('reset', '1').subject).toMatch(/Reset/);
    expect(alreadyRegisteredEmail().text).not.toMatch(/\d{6}/);
  });

  it('hashes passwords one way and checks them; no account never matches', async () => {
    const hash = await hashPassword(' a long passphrase ', 4);
    expect(hash).not.toContain('passphrase');
    expect(await checkPassword(' a long passphrase ', hash)).toBe(true);
    expect(await checkPassword('a long passphrase', hash)).toBe(false);
    expect(await checkPassword(' a long passphrase ', null)).toBe(false);
  });

  it('refuses the log transport in production and half-set review credentials', () => {
    const base = { NODE_ENV: 'development', MONGODB_URI: 'mongodb://localhost:27017/x' };
    expect(() =>
      loadConfig({
        ...base,
        NODE_ENV: 'production',
        ...AGE_ASSURANCE_PROD,
        MAIL_TRANSPORT: 'log',
        PUBLIC_API_URL: 'https://x.example',
        CORS_ORIGINS: 'https://x.example',
      }),
    ).toThrow(/MAIL_TRANSPORT/);
    expect(() => loadConfig({ ...base, REVIEW_EMAIL: 'review@example.com' })).toThrow(/REVIEW_PASSWORD/);
    expect(() => loadConfig({ ...base, MAIL_TRANSPORT: 'gmail' })).toThrow(/EMAIL_USER/);
    expect(() => loadConfig({ ...base, EMAIL_USER: 'blinger@example.com' })).toThrow(/EMAIL_APP_PASSWORD/);
    expect(loadConfig(base).mail.transport).toBe('log');
    // As in api-oq-agile-athletes: the two Gmail settings are enough.
    const gmail = loadConfig({
      ...base,
      EMAIL_USER: 'blinger@example.com',
      EMAIL_APP_PASSWORD: 'abcd efgh ijkl mnop',
    });
    expect(gmail.mail).toMatchObject({ transport: 'gmail', from: 'Blinger <blinger@example.com>' });
  });
});

describe('staging mode', () => {
  const prod = {
    NODE_ENV: 'production',
    ...AGE_ASSURANCE_PROD,
    MONGODB_URI: 'mongodb://localhost:27017/x',
    PUBLIC_API_URL: 'https://x.example',
    CORS_ORIGINS: 'https://x.example',
    MODERATION_HASH_SECRET: 'fictional-moderation-hash-secret-0123456789',
  };
  it('allows fixtures in development, tests and staging mode only; a missing DEPLOY_ENV means production', () => {
    expect(
      loadConfig({ NODE_ENV: 'development', MONGODB_URI: 'mongodb://localhost:27017/x' }).fixturesAllowed,
    ).toBe(true);
    expect(loadConfig(prod).deployEnv).toBe('production');
    expect(loadConfig(prod).fixturesAllowed).toBe(false);
    expect(loadConfig({ ...prod, DEPLOY_ENV: 'staging' }).fixturesAllowed).toBe(true);
  });
});
