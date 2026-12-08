import type { Request } from 'express';
import type { AppConfig } from '../../config/index.js';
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
}): RegionCheck {
  return (req) => {
    if (deps.regions.check === 'off') return 'available';
    return decideRegion({
      ipCountry: deps.geo.country(deps.regions.testIp ?? req.ip),
      storeCountry: normaliseCountry(req.get(STORE_COUNTRY_HEADER)),
      blocked: deps.regions.blocked,
    });
  };
}
