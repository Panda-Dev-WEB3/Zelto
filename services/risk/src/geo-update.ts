/**
 * bun run risk:geo-update: downloads DB-IP's free "IP to Country Lite" MMDB (CC BY 4.0) for this month, or last
 * month's until this month's is published, checks it opens, and writes it to RISK_GEO_DB (default
 * data/dbip-country-lite.mmdb, git-ignored). The image runs it at build time; the API logs the month at startup.
 */
import { mkdir, rename } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { type Fetch, geoFromBuffer } from '@zelto/risk';

export const GEO_DB_DEFAULT = join(import.meta.dir, '..', '..', '..', 'data', 'dbip-country-lite.mmdb');
export const geoUrl = (month: string) => `https://download.db-ip.com/free/dbip-country-lite-${month}.mmdb.gz`;
const monthOf = (d: Date) => d.toISOString().slice(0, 7);
const previousMonth = (d: Date) => new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() - 1, 1));

export async function downloadGeo(o: {
  fetch?: Fetch;
  now?: Date;
  path: string;
  log?: (m: string) => void;
}): Promise<{ month: string; bytes: number }> {
  const get = o.fetch ?? fetch;
  const now = o.now ?? new Date();
  for (const d of [now, previousMonth(now)]) {
    const month = monthOf(d);
    const res = await get(geoUrl(month), { signal: AbortSignal.timeout(120_000) });
    if (res.status === 404) {
      o.log?.(`DB-IP Country Lite ${month} is not published yet`);
      continue;
    }
    if (!res.ok) throw new Error(`DB-IP Country Lite ${month}: HTTP ${res.status}`);
    const mmdb = Bun.gunzipSync(new Uint8Array(await res.arrayBuffer()));
    geoFromBuffer(Buffer.from(mmdb)); // throws if it is not a readable MaxMind DB
    await mkdir(dirname(o.path), { recursive: true });
    await Bun.write(`${o.path}.tmp`, mmdb);
    await rename(`${o.path}.tmp`, o.path);
    return { month, bytes: mmdb.length };
  }
  throw new Error('no DB-IP Country Lite edition for this month or last month');
}

if (import.meta.main) {
  const path = process.env.RISK_GEO_DB ?? GEO_DB_DEFAULT;
  const r = await downloadGeo({ path, log: (m) => console.log(`[risk] ${m}`) });
  console.log(`[risk] IP geolocation by DB-IP: Country Lite ${r.month} (${r.bytes} bytes) -> ${path}`);
}
