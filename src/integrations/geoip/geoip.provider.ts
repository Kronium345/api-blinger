/**
 * Plan 18: IP address → country, used only to decide whether Spark Coach may answer. The address and the
 * country are looked up in memory and never stored or logged.
 */
export interface CountryResolver {
  /** False when the database couldn't be loaded: every lookup returns null (Coach is then refused). */
  readonly ready: boolean;
  /** Upper-case ISO 3166-1 alpha-2, or null for private, reserved or unknown addresses. */
  country(ip: string | undefined): string | null;
}

/** Strips the IPv4-mapped IPv6 prefix Node reports for IPv4 clients on a dual-stack socket. */
export function plainIp(ip: string | undefined): string | undefined {
  return ip?.startsWith('::ffff:') ? ip.slice(7) : ip;
}

/** Tests and development: a fixed address → country table. */
export function createFixedCountryResolver(table: Record<string, string>): CountryResolver {
  return {
    ready: true,
    country: (ip) => {
      const key = plainIp(ip);
      return key ? (table[key] ?? null) : null;
    },
  };
}

export const unavailableCountryResolver: CountryResolver = { ready: false, country: () => null };
