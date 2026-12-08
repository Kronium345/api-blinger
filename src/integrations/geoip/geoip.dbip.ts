import { readFileSync } from 'node:fs';
import { Reader, validate, type CountryResponse } from 'maxmind';
import { plainIp, unavailableCountryResolver, type CountryResolver } from './geoip.provider.js';

/**
 * DB-IP "IP to Country Lite" (CC BY 4.0, https://db-ip.com), refreshed monthly by `npm run geo:update`.
 * Loaded once at startup; returns the unavailable resolver if the file is missing or unreadable.
 */
export function loadDbIpCountryResolver(path: string): CountryResolver {
  let reader: Reader<CountryResponse>;
  try {
    reader = new Reader<CountryResponse>(readFileSync(path));
  } catch {
    return unavailableCountryResolver;
  }
  return {
    ready: true,
    country(ip) {
      const address = plainIp(ip);
      if (!address || !validate(address)) return null;
      const code = reader.get(address)?.country?.iso_code;
      return code && /^[A-Za-z]{2}$/.test(code) ? code.toUpperCase() : null;
    },
  };
}
