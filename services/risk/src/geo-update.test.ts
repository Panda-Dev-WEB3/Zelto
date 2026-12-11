import { expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { type Fetch, openGeo } from '@zelto/risk';
import { countryMmdb } from '@zelto/risk/testing';
import { downloadGeo, geoUrl } from './geo-update';

test("downloads this month's edition, falls back to last month on 404, writes a readable database", async () => {
  const dir = mkdtempSync(join(tmpdir(), 'zelto-geo-'));
  try {
    const gz = Bun.gzipSync(new Uint8Array(countryMmdb([{ cidr: '203.0.113.0/24', country: 'IR' }])));
    const asked: string[] = [];
    const fetch: Fetch = async (url) => {
      asked.push(url);
      return url.includes('2026-12') ? new Response('not yet', { status: 404 }) : new Response(gz);
    };
    const path = join(dir, 'geo.mmdb');
    const r = await downloadGeo({ fetch, now: new Date('2026-12-02T00:00:00Z'), path });
    expect(r.month).toBe('2026-11');
    expect(asked).toEqual([geoUrl('2026-12'), geoUrl('2026-11')]);
    expect(geoUrl('2026-11')).toBe('https://download.db-ip.com/free/dbip-country-lite-2026-11.mmdb.gz');
    expect((await openGeo(path)).country('203.0.113.9')).toBe('IR');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a server error or a missing edition fails the build', async () => {
  const path = join(tmpdir(), 'zelto-geo-never.mmdb');
  await expect(downloadGeo({ fetch: async () => new Response('x', { status: 500 }), path })).rejects.toThrow(
    /HTTP 500/,
  );
  await expect(downloadGeo({ fetch: async () => new Response('x', { status: 404 }), path })).rejects.toThrow(
    /no DB-IP Country Lite edition/,
  );
});
