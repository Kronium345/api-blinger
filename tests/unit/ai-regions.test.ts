import type { Request } from 'express';
import { describe, expect, it } from 'vitest';
import { ConfigError, loadConfig, parseEnv } from '../../src/config/index.js';
import { createProviders } from '../../src/container.js';
import {
  createFixedCountryResolver,
  unavailableCountryResolver,
} from '../../src/integrations/geoip/geoip.provider.js';
import { loadDbIpCountryResolver } from '../../src/integrations/geoip/geoip.dbip.js';
import { createRegionCheck, forwardedHops, ipKind } from '../../src/modules/ai/ai-region-check.js';
import { decideRegion, normaliseCountry, SUPPORTED_COUNTRIES } from '../../src/modules/ai/ai-regions.js';
import { withRegion, capabilitiesFor } from '../../src/modules/usage/plans.js';
import { AGE_ASSURANCE_PROD } from '../helpers/test-app.js';

/** Plan 18: Spark Coach only where OpenAI supports it. */

describe('supported list', () => {
  it('includes the UK, US and EU, and leaves out China mainland and the other unsupported places', () => {
    for (const c of ['GB', 'US', 'IE', 'FR', 'DE', 'NG', 'JM', 'TW', 'UA'])
      expect(SUPPORTED_COUNTRIES.has(c)).toBe(true);
    for (const c of ['CN', 'HK', 'MO', 'RU', 'BY', 'IR', 'KP', 'SY', 'CU', 'VE']) {
      expect(SUPPORTED_COUNTRIES.has(c)).toBe(false);
    }
  });
});

describe('normaliseCountry', () => {
  it('accepts alpha-2 and alpha-3 store codes in any case', () => {
    expect(normaliseCountry('GBR')).toBe('GB');
    expect(normaliseCountry('usa')).toBe('US');
    expect(normaliseCountry('CHN')).toBe('CN');
    expect(normaliseCountry(' gb ')).toBe('GB');
  });

  it('rejects anything that is not a country code', () => {
    for (const v of [undefined, null, '', 'ZZ', 'XYZ', 'GREAT BRITAIN', 'G'])
      expect(normaliseCountry(v)).toBeNull();
  });
});

describe('decideRegion', () => {
  it('allows only when both signals are known and supported', () => {
    expect(decideRegion({ ipCountry: 'GB', storeCountry: 'GB' })).toBe('available');
    expect(decideRegion({ ipCountry: 'FR', storeCountry: 'US' })).toBe('available');
  });

  it('refuses when either signal is unsupported, even if the other is unknown', () => {
    expect(decideRegion({ ipCountry: 'CN', storeCountry: 'GB' })).toBe('region-unsupported');
    expect(decideRegion({ ipCountry: 'GB', storeCountry: 'CN' })).toBe('region-unsupported');
    expect(decideRegion({ ipCountry: 'HK', storeCountry: null })).toBe('region-unsupported');
    expect(decideRegion({ ipCountry: null, storeCountry: 'RU' })).toBe('region-unsupported');
  });

  it('treats a missing signal as unknown', () => {
    expect(decideRegion({ ipCountry: null, storeCountry: 'GB' })).toBe('region-unknown');
    expect(decideRegion({ ipCountry: 'GB', storeCountry: null })).toBe('region-unknown');
    expect(decideRegion({ ipCountry: null, storeCountry: null })).toBe('region-unknown');
  });

  it('can refuse extra countries, never add one', () => {
    expect(decideRegion({ ipCountry: 'UA', storeCountry: 'UA', blocked: ['UA'] })).toBe('region-unsupported');
    expect(decideRegion({ ipCountry: 'GB', storeCountry: 'GB', blocked: ['UA'] })).toBe('available');
  });
});

describe('createRegionCheck', () => {
  const req = (ip: string, store?: string) =>
    ({
      ip,
      get: (h: string) => (h.toLowerCase() === 'x-store-country' ? store : undefined),
    }) as unknown as Request;
  const geo = createFixedCountryResolver({ '81.2.69.142': 'GB', '1.2.4.8': 'CN' });
  const regions = {
    check: 'enforce' as const,
    storeCountry: 'required' as const,
    blocked: [],
    testIp: undefined,
    dbPath: 'unused',
  };

  it('combines the IP country and the X-Store-Country header', () => {
    const check = createRegionCheck({ regions, geo });
    expect(check(req('81.2.69.142', 'GBR'))).toBe('available');
    expect(check(req('::ffff:81.2.69.142', 'GB'))).toBe('available');
    expect(check(req('1.2.4.8', 'GBR'))).toBe('region-unsupported');
    expect(check(req('81.2.69.142'))).toBe('region-unknown');
    expect(check(req('10.0.0.5', 'GBR'))).toBe('region-unknown'); // private address
  });

  it('lets the IP country decide when no store country is sent, in optional mode only', () => {
    const check = createRegionCheck({ regions: { ...regions, storeCountry: 'optional' }, geo });
    expect(check(req('81.2.69.142'))).toBe('available');
    expect(check(req('81.2.69.142', 'CHN'))).toBe('region-unsupported'); // a sent store country still counts
    expect(check(req('81.2.69.142', 'Narnia'))).toBe('region-unknown'); // sent but unreadable stays strict
    expect(check(req('10.0.0.5'))).toBe('region-unknown'); // the IP country is still required
    expect(check(req('1.2.4.8'))).toBe('region-unsupported');
  });

  it('uses AI_REGION_TEST_IP instead of the client address, and does nothing when off', () => {
    expect(
      createRegionCheck({ regions: { ...regions, testIp: '1.2.4.8' }, geo })(req('81.2.69.142', 'GB')),
    ).toBe('region-unsupported');
    expect(createRegionCheck({ regions: { ...regions, check: 'off' }, geo })(req('1.2.4.8', 'CHN'))).toBe(
      'available',
    );
  });

  it('refuses everything when the database is missing', () => {
    expect(createRegionCheck({ regions, geo: unavailableCountryResolver })(req('81.2.69.142', 'GB'))).toBe(
      'region-unknown',
    );
    expect(loadDbIpCountryResolver('data/does-not-exist.mmdb').ready).toBe(false);
  });
});

describe('region diagnostics', () => {
  const geo = createFixedCountryResolver({ '81.2.69.142': 'GB' });
  const regions = {
    check: 'enforce' as const,
    storeCountry: 'required' as const,
    blocked: [],
    testIp: undefined,
    dbPath: 'unused',
  };
  const req = (ip: string, headers: Record<string, string>) =>
    ({ ip, get: (h: string) => headers[h.toLowerCase()] }) as unknown as Request;

  it('logs which signal was missing, never the address or a country', () => {
    const logs: unknown[] = [];
    const logger = { info: (obj: unknown) => logs.push(obj) } as never;
    const check = createRegionCheck({ regions, geo, logger });
    check(req('10.1.2.3', { 'x-store-country': 'GB', 'x-forwarded-for': '81.2.69.142, 10.1.2.3' }));
    expect(logs).toEqual([
      {
        ipCountryFound: false,
        ipKind: 'private',
        forwardedHops: 2,
        storeCountrySent: true,
        storeCountryValid: true,
        countryDbReady: true,
      },
    ]);
    expect(JSON.stringify(logs)).not.toMatch(/81\.2|10\.1|GB/);
    check(req('81.2.69.142', { 'x-store-country': 'GB' }));
    expect(logs).toHaveLength(1); // nothing logged when available
  });

  it('classifies addresses without exposing them', () => {
    expect(ipKind(undefined)).toBe('none');
    expect(ipKind('::ffff:192.168.0.4')).toBe('private');
    expect(ipKind('172.20.1.1')).toBe('private');
    expect(ipKind('81.2.69.142')).toBe('public');
    expect(ipKind('fd00::1')).toBe('private');
    expect(ipKind('2a00:1450::1')).toBe('public');
    expect(forwardedHops(undefined)).toBe(0);
    expect(forwardedHops('1.1.1.1, 2.2.2.2,3.3.3.3')).toBe(3);
  });
});

describe('withRegion', () => {
  it('drops Spark Coach and the AI date planner, keeps the rest of Plus', () => {
    const plus = { plan: 'plus', capabilities: capabilitiesFor('plus') };
    expect(withRegion(plus, 'available')).toMatchObject({
      capabilities: { sparkCoach: true, aiDatePlanner: true },
      availability: { sparkCoach: 'available' },
    });
    expect(withRegion(plus, 'region-unsupported')).toMatchObject({
      capabilities: { sparkCoach: false, aiDatePlanner: false, undoLastPass: true, incomingLikesList: true },
      availability: { sparkCoach: 'region-unsupported' },
    });
  });
});

describe('region config', () => {
  const base = { MONGODB_URI: 'mongodb://localhost:27017/blinger_test' };
  const prodAi = {
    ...base,
    NODE_ENV: 'production',
    ...AGE_ASSURANCE_PROD,
    PUBLIC_API_URL: 'https://api.blinger.example',
    MODERATION_HASH_SECRET: 'fictional-moderation-hash-secret-0123456789',
    AI_ENABLED: 'true',
    OPENAI_API_KEY: 'sk-FICTIONAL',
    AI_MONTHLY_BUDGET: '5',
  };
  const problems = (env: Record<string, string>) => {
    try {
      parseEnv(env);
    } catch (error) {
      if (error instanceof ConfigError) return error.problems;
      throw error;
    }
    return [];
  };

  it('enforces in production and is off elsewhere by default', () => {
    expect(loadConfig(prodAi).ai.regions.check).toBe('enforce');
    expect(loadConfig(base).ai.regions.check).toBe('off');
  });

  it('refuses off and a test address in production, and bad blocked codes anywhere', () => {
    expect(problems({ ...prodAi, AI_REGION_CHECK: 'off' })).toEqual([
      expect.stringContaining('AI_REGION_CHECK'),
    ]);
    expect(problems({ ...prodAi, AI_REGION_TEST_IP: '1.2.4.8' })).toEqual([
      expect.stringContaining('AI_REGION_TEST_IP'),
    ]);
    expect(problems({ ...base, AI_BLOCKED_COUNTRIES: 'CN,China' })).toEqual([
      expect.stringContaining('AI_BLOCKED_COUNTRIES'),
    ]);
    expect(loadConfig({ ...base, AI_BLOCKED_COUNTRIES: 'ua, by' }).ai.regions.blocked).toEqual(['UA', 'BY']);
  });

  it('stops startup in production with Coach on and no country database', () => {
    const config = loadConfig({ ...prodAi, GEOIP_DB_PATH: 'data/does-not-exist.mmdb' });
    expect(() => createProviders(config)).toThrow(/country database/);
  });
});
