/**
 * Country of an IP from DB-IP's free "IP to Country Lite" MMDB (CC BY 4.0, monthly; credited in the dashboard
 * footer), read with the `maxmind` reader. An IP the database cannot place is allowed (null).
 */
import { type CountryResponse, Reader } from 'maxmind';

export const DEFAULT_BLOCKED = 'CU,IR,KP,SY,RU,BY';

export type Geo = { country: (ip: string | null) => string | null; builtAt: Date };

export function geoFromBuffer(buf: Buffer): Geo {
  const reader = new Reader<CountryResponse>(buf);
  return {
    builtAt: reader.metadata.buildEpoch,
    country: (ip) => {
      if (!ip) return null;
      try {
        return reader.get(ip)?.country?.iso_code ?? null;
      } catch {
        return null; // not an IP, or IPv6 against an IPv4-only database
      }
    },
  };
}

export async function openGeo(path: string): Promise<Geo> {
  return geoFromBuffer(Buffer.from(await Bun.file(path).arrayBuffer()));
}

/**
 * RISK_BLOCKED_COUNTRIES: comma-separated ISO codes, whitespace allowed (default Cuba, Iran, North Korea, Syria,
 * Russia, Belarus when undefined). An empty or malformed value throws, so a typo fails at startup instead of
 * silently blocking nobody.
 */
export function parseBlocked(v: string = DEFAULT_BLOCKED): ReadonlySet<string> {
  const codes = v.split(',').map((c) => c.trim().toUpperCase());
  const bad = codes.filter((c) => !/^[A-Z]{2}$/.test(c));
  if (bad.length)
    throw new Error(
      `RISK_BLOCKED_COUNTRIES must be a comma-separated list of two-letter country codes (e.g. ${DEFAULT_BLOCKED}); got ${JSON.stringify(v)}`,
    );
  return new Set(codes);
}

export const isBlocked = (blocked: ReadonlySet<string>, country: string | null): boolean =>
  country !== null && blocked.has(country.toUpperCase());
