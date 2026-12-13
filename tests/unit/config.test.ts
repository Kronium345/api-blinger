import { describe, expect, it } from 'vitest';
import { ConfigError, loadConfig, parseEnv } from '../../src/config/index.js';
import { AGE_ASSURANCE_PROD } from '../helpers/test-app.js';

const base = { MONGODB_URI: 'mongodb://localhost:27017/blinger_test' };

const prod = {
  ...base,
  NODE_ENV: 'production',
  ...AGE_ASSURANCE_PROD,
  PUBLIC_API_URL: 'https://api.blinger.example',
  CORS_ORIGINS: 'https://app.blinger.example',
  MODERATION_HASH_SECRET: 'fictional-moderation-hash-secret-0123456789',
};

function problems(env: Record<string, string>): string[] {
  try {
    parseEnv(env);
  } catch (error) {
    if (error instanceof ConfigError) return error.problems;
    throw error;
  }
  return [];
}

describe('config', () => {
  it('applies safe defaults', () => {
    const config = loadConfig(base);
    expect(config.env).toBe('development');
    expect(config.port).toBe(5000);
    expect(config.ai.enabled).toBe(false);
    expect(config.http.trustProxy).toBe(false);
    expect(config.http.corsOrigins).toEqual([]);
    expect(config.http.apiDocsEnabled).toBe(true);
    expect(config.mongo.autoIndex).toBe(true);
    expect(config.revenueCat.environment).toBe('sandbox');
  });

  it('requires MONGODB_URI and rejects non-mongo schemes', () => {
    expect(problems({})).toEqual(expect.arrayContaining([expect.stringContaining('MONGODB_URI')]));
    expect(problems({ MONGODB_URI: 'postgres://x' })).toEqual([expect.stringContaining('MONGODB_URI')]);
  });

  it('parses lists, booleans, numbers and trust proxy', () => {
    const config = loadConfig({
      ...base,
      CORS_ORIGINS: 'http://a.test, http://b.test ,',
      TRUST_PROXY: '1',
      PORT: '5050',
      API_DOCS_ENABLED: 'false',
    });
    expect(config.http.corsOrigins).toEqual(['http://a.test', 'http://b.test']);
    expect(config.http.trustProxy).toBe(1);
    expect(config.port).toBe(5050);
    expect(config.http.apiDocsEnabled).toBe(false);
  });

  it('treats empty strings as unset', () => {
    const config = loadConfig({ ...base, OPENAI_MODEL: '', PUBLIC_API_URL: '' });
    expect(config.ai.model).toBe('gpt-6-luna');
    expect(config.publicApiUrl).toBeUndefined();
  });

  it('fails closed when AI is enabled without a key and a budget', () => {
    expect(problems({ ...base, AI_ENABLED: 'true' })).toEqual(
      expect.arrayContaining([
        expect.stringContaining('OPENAI_API_KEY'),
        expect.stringContaining('AI_MONTHLY_BUDGET'),
      ]),
    );
  });

  it('enforces production rules', () => {
    expect(problems(prod)).toEqual([]);
    const config = loadConfig(prod);
    expect(config.http.apiDocsEnabled).toBe(false);
    expect(config.mongo.autoIndex).toBe(false);

    expect(problems({ ...prod, PUBLIC_API_URL: 'http://api.blinger.example' })).toEqual([
      expect.stringContaining('PUBLIC_API_URL'),
    ]);
    expect(problems({ ...prod, CORS_ORIGINS: '*' })).toEqual(
      expect.arrayContaining([expect.stringContaining('CORS_ORIGINS')]),
    );
    const { MODERATION_HASH_SECRET: _unset, ...noHashSecret } = prod;
    expect(problems(noHashSecret)).toEqual([expect.stringContaining('MODERATION_HASH_SECRET')]);
    expect(problems({ ...prod, API_DOCS_ENABLED: 'true' })).toEqual([
      expect.stringContaining('API_DOCS_ENABLED'),
    ]);
    expect(problems({ ...prod, REVENUECAT_SECRET_API_KEY: 'sk_fictional' })).toEqual([
      expect.stringContaining('REVENUECAT_PROJECT_ID'),
      expect.stringContaining('REVENUECAT_WEBHOOK_AUTH'),
    ]);
    expect(
      problems({
        ...prod,
        REVENUECAT_SECRET_API_KEY: 'sk_fictional',
        REVENUECAT_PROJECT_ID: 'proj_fictional',
      }),
    ).toEqual([expect.stringContaining('REVENUECAT_WEBHOOK_AUTH')]);
    expect(problems({ ...base, AUTH_ISSUER: 'https://auth.fictional.test/' })).toEqual([
      expect.stringContaining('AUTH_JWKS_URL'),
    ]);
  });

  it('rejects weak shared secrets', () => {
    expect(problems({ ...base, REVENUECAT_WEBHOOK_AUTH: 'short' })).toEqual([
      expect.stringContaining('REVENUECAT_WEBHOOK_AUTH'),
    ]);
  });

  it('never echoes values in error messages', () => {
    const secret = 'mongodb-secret-value-FICTIONAL';
    try {
      parseEnv({ MONGODB_URI: secret, PORT: 'not-a-port', REVENUECAT_WEBHOOK_AUTH: 'tiny-secret-FICTIONAL' });
      expect.unreachable();
    } catch (error) {
      const message = (error as Error).message;
      expect(message).toContain('MONGODB_URI');
      expect(message).toContain('PORT');
      expect(message).not.toContain(secret);
      expect(message).not.toContain('not-a-port');
      expect(message).not.toContain('tiny-secret-FICTIONAL');
    }
  });
});
