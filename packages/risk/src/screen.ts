/**
 * Screening: `Screener` is the seam a paid provider (Chainalysis, TRM, Elliptic) plugs into later; `listScreener`
 * reads the free lists stored in `screen_list`. The lists are replaced whole per source, in one transaction.
 */
import { type Db, type DbOrTx, screenList } from '@zelto/db';
import { and, eq, inArray, notInArray, sql } from 'drizzle-orm';
import { logEvent } from './holds';
import {
  type ExploitEntry,
  type Fetch,
  type ListEntry,
  normalizeAddress,
  OFAC_SDN_URL,
  parseSdnXml,
} from './lists';

export type ScreenHit = { address: string; source: string; label: string };
export interface Screener {
  check(addresses: readonly string[]): Promise<ScreenHit[]>;
}

export function listScreener(db: DbOrTx): Screener {
  return {
    async check(addresses) {
      const list = [...new Set(addresses.map(normalizeAddress).filter((a): a is string => a !== null))];
      if (!list.length) return [];
      return db
        .select({ address: screenList.address, source: screenList.source, label: screenList.label })
        .from(screenList)
        .where(inArray(screenList.address, list));
    },
  };
}

/** Makes `source` hold exactly `entries` (removals honoured). */
export async function replaceList(db: Db, source: string, all: ListEntry[]) {
  // One row per address (the last label wins): a duplicate in one INSERT .. ON CONFLICT DO UPDATE would fail.
  const entries = [...new Map(all.map((e) => [e.address, e])).values()];
  return db.transaction(async (tx) => {
    const keep = entries.map((e) => e.address);
    const removed = await tx
      .delete(screenList)
      .where(
        keep.length
          ? and(eq(screenList.source, source), notInArray(screenList.address, keep))
          : eq(screenList.source, source),
      )
      .returning({ address: screenList.address });
    const existing = new Set(
      (
        await tx.select({ address: screenList.address }).from(screenList).where(eq(screenList.source, source))
      ).map((r) => r.address),
    );
    if (entries.length)
      await tx
        .insert(screenList)
        .values(entries.map((e) => ({ address: e.address, source, label: e.label })))
        .onConflictDoUpdate({
          target: [screenList.address, screenList.source],
          set: { label: sql`excluded.label` },
        });
    const added = entries.filter((e) => !existing.has(e.address));
    return { count: entries.length, added: added.length, removed: removed.length };
  });
}

export type ListUpdate =
  | { ok: true; count: number; added: number; removed: number }
  | { ok: false; error: string };

/** Downloads SDN.XML and replaces the 'ofac' rows. A failure, or zero addresses parsed, keeps the old list. */
export async function updateOfac(db: Db, fetchFn: Fetch = fetch, url = OFAC_SDN_URL): Promise<ListUpdate> {
  let entries: ListEntry[];
  try {
    const res = await fetchFn(url, { signal: AbortSignal.timeout(120_000) });
    if (!res.ok) throw new Error(`SDN.XML: HTTP ${res.status}`);
    entries = parseSdnXml(await res.text());
    if (!entries.length) throw new Error('SDN.XML: no digital currency addresses parsed');
  } catch (e) {
    const error = e instanceof Error ? e.message : String(e);
    await logEvent(db, { kind: 'list_update', action: 'skipped', detail: { source: 'ofac', error } });
    return { ok: false, error };
  }
  const r = await replaceList(db, 'ofac', entries);
  await logEvent(db, { kind: 'list_update', action: 'allowed', detail: { source: 'ofac', ...r } });
  return { ok: true, ...r };
}

/** Loads services/risk/lists/exploits.json (already parsed) as source 'exploits'. */
export async function loadExploits(db: Db, entries: ExploitEntry[]) {
  const r = await replaceList(
    db,
    'exploits',
    entries.map((e) => ({ address: e.address, label: `${e.label} (${e.source_url})` })),
  );
  await logEvent(db, { kind: 'list_update', action: 'allowed', detail: { source: 'exploits', ...r } });
  return r;
}
