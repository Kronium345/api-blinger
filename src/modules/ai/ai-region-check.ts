import { isIP } from 'node:net';
import type { Request } from 'express';
import type { AppConfig } from '../../config/index.js';
import type { Logger } from '../../lib/logger.js';
import type { CountryResolver } from '../../integrations/geoip/geoip.provider.js';
import { decideRegion, normaliseCountry, type SparkCoachAvailability } from './ai-regions.js';

/** The header the app sends with the App Store / Play account country (RevenueCat `getStorefront()`). */
export const STORE_COUNTRY_HEADER = 'X-Store-Country';

export type RegionCheck = (req: Request) => SparkCoachAvailability;

/**
 * Plan 18: both the IP country and the store country must be supported. Never uses GPS, locale or the
 * profile area. Nothing about the request is stored or logged here.
 */
export function createRegionCheck(deps: {
  regions: AppConfig['ai']['regions'];
  geo: CountryResolver;
  /** Diagnostics only: when Coach is refused, logs which signal was missing, never the address or a country. */
  logger?: Logger;
}): RegionCheck {
  return (req) => {
    if (deps.regions.check === 'off') return 'available';
    const ip = deps.regions.testIp ?? req.ip;
    const ipCountry = deps.geo.country(ip);
    const storeCountry = normaliseCountry(req.get(STORE_COUNTRY_HEADER));
    const result = decideRegion({
      ipCountry,
      storeCountry,
      blocked: deps.regions.blocked,
      // Optional only covers a header that wasn't sent; one that was sent but can't be read stays unknown.
      storeCountryRule: req.get(STORE_COUNTRY_HEADER) === undefined ? deps.regions.storeCountry : 'required',
    });
    if (result === 'region-unknown') {
      deps.logger?.info(
        {
          ipCountryFound: ipCountry !== null,
          ipKind: ipKind(ip),
          forwardedHops: forwardedHops(req.get('x-forwarded-for')),
          storeCountrySent: req.get(STORE_COUNTRY_HEADER) !== undefined,
          storeCountryValid: storeCountry !== null,
          countryDbReady: deps.geo.ready,
        },
        'Spark Coach region unknown',
      );
    }
    return result;
  };
}

/** What kind of address the server saw (never the address itself). */
export function ipKind(ip: string | undefined): 'none' | 'private' | 'public' {
  if (!ip) return 'none';
  const v4 = ip.startsWith('::ffff:') ? ip.slice(7) : ip;
  if (isIP(v4) === 4) {
    const [a, b] = v4.split('.').map(Number) as [number, number];
    const isPrivate =
      a === 10 ||
      a === 127 ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168) ||
      (a === 169 && b === 254) ||
      (a === 100 && b >= 64 && b <= 127);
    return isPrivate ? 'private' : 'public';
  }
  if (isIP(v4) === 6) {
    const lower = v4.toLowerCase();
    return lower === '::1' || lower.startsWith('fc') || lower.startsWith('fd') || lower.startsWith('fe80')
      ? 'private'
      : 'public';
  }
  return 'none';
}

/** How many addresses X-Forwarded-For carries (to tune TRUST_PROXY), never the addresses. */
export function forwardedHops(header: string | undefined): number {
  return header ? header.split(',').filter((part) => part.trim() !== '').length : 0;
}
