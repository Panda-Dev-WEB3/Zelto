/**
 * Screening jobs (M9a, backend spec §8). Every 30 s: project USDC transfers to new accounts, then screen unscreened
 * deposits; a listed sender puts the receiving account on hold (risk_events deposit_hit/hold + risk_holds), once per
 * deposit. Daily: refresh OFAC (a failure keeps the old list) and exploits.json, then rescreen every deposit sender
 * (a new listing catches old money). Zelto-to-Zelto payments are USDC transfers too and are screened the same way.
 */
import { join } from 'node:path';
import { type Db, deposits, screenList } from '@zelto/db';
import {
  type Fetch,
  type ListUpdate,
  loadExploits,
  logEvent,
  parseExploits,
  type Screener,
  type ScreenHit,
  setHold,
  updateOfac,
} from '@zelto/risk';
import { and, asc, isNull, type SQL, sql } from 'drizzle-orm';

export const EXPLOITS_PATH = join(import.meta.dir, '..', 'lists', 'exploits.json');
type Log = (msg: string) => void;
type Deposit = typeof deposits.$inferSelect;

/**
 * Projects stored USDC transfers to Zelto accounts into deposits (the indexer only projects transfers to accounts
 * that already exist). `recentOnly`: accounts created in the last day (the 30 s pass); the daily pass does all.
 */
export async function syncDeposits(db: Db, opts: { recentOnly?: boolean } = {}): Promise<number> {
  const recent = opts.recentOnly ? sql`and a.created_at > now() - interval '1 day'` : sql``;
  // Driven from the accounts (recent ones only for the 30 s pass) into chain_logs_usdc_to_idx.
  const rows = await db.execute(sql`
    insert into deposits (tx, log_index, account_id, from_addr, amount, block, at)
    select l.tx_hash, l.log_index, a.id, lower(l.args->>'from'), (l.args->>'value')::numeric / 1000000,
           l.block_number, l.block_time
    from accounts a
    join chain_logs l on lower(l.args->>'to') = lower(a.address)
    where l.contract = 'usdc' and l.event = 'Transfer' and (l.args->>'value')::numeric > 0 ${recent}
    on conflict do nothing
    returning tx`);
  return rows.length;
}

export async function screenDeposits(
  db: Db,
  screener: Screener,
  all: Deposit[],
  log: Log = () => {},
): Promise<{ hits: number; held: number }> {
  // Defence in depth: a zero-value Transfer is spoofable by anyone and is never a deposit.
  const rows = all.filter((r) => Number(r.amount) > 0);
  if (!rows.length) return { hits: 0, held: 0 };
  const listed = new Map<string, ScreenHit[]>();
  for (const h of await screener.check(rows.map((r) => r.fromAddr)))
    listed.set(h.address, [...(listed.get(h.address) ?? []), h]);
  let hits = 0;
  let held = 0;
  for (const d of rows) {
    const found = listed.get(d.fromAddr);
    if (!found) continue;
    hits++;
    const newHold = await db.transaction(async (tx) => {
      // One hit per deposit, enforced by risk_events_deposit_hit_uq: concurrent passes insert it once, and a
      // cleared hold is not re-opened by the same money.
      const detail = { tx: d.tx, logIndex: d.logIndex, from: d.fromAddr, amount: d.amount, lists: found };
      const inserted = await tx.execute(sql`
        insert into risk_events (account_id, kind, action, detail)
        values (${d.accountId}, 'deposit_hit', 'hold', ${JSON.stringify(detail)}::jsonb)
        on conflict ((detail->>'tx'), (detail->>'logIndex')) where kind = 'deposit_hit' do nothing
        returning id`);
      const row = inserted[0] as { id: string | bigint } | undefined;
      if (!row) return false;
      return setHold(tx, {
        accountId: d.accountId,
        reason: `USDC received from a listed address (${found.map((f) => f.label).join('; ')})`,
        eventId: BigInt(row.id),
      });
    });
    if (newHold) {
      held++;
      log(`hold: account ${d.accountId} received ${d.amount} USDC from listed ${d.fromAddr}`);
    }
  }
  return { hits, held };
}

export async function screenNewDeposits(o: { db: Db; screener: Screener; log?: Log; batch?: number }) {
  await syncDeposits(o.db, { recentOnly: true });
  const rows = await o.db
    .select()
    .from(deposits)
    .where(isNull(deposits.screenedAt))
    .orderBy(asc(deposits.block), asc(deposits.logIndex))
    .limit(o.batch ?? 1000);
  const r = await screenDeposits(o.db, o.screener, rows, o.log);
  if (rows.length)
    await o.db
      .update(deposits)
      .set({ screenedAt: new Date() })
      .where(
        sql`(${deposits.tx}, ${deposits.logIndex}) in (${sql.join(
          rows.map((d) => sql`(${d.tx}, ${d.logIndex})`),
          sql`, `,
        )})`,
      );
  return { screened: rows.length, ...r };
}

/** Rescreens only deposits whose sender is on a list (deposits_from_idx), paged by key. */
export async function rescreenAll(o: { db: Db; screener: Screener; log?: Log }) {
  await syncDeposits(o.db);
  let screened = 0;
  let hits = 0;
  let held = 0;
  let after: SQL | undefined;
  for (;;) {
    const rows = await o.db
      .select()
      .from(deposits)
      .where(
        and(
          sql`exists (select 1 from ${screenList} where ${screenList.address} = ${deposits.fromAddr})`,
          after,
        ),
      )
      .orderBy(asc(deposits.tx), asc(deposits.logIndex))
      .limit(5000);
    if (!rows.length) break;
    const r = await screenDeposits(o.db, o.screener, rows, o.log);
    screened += rows.length;
    hits += r.hits;
    held += r.held;
    const last = rows[rows.length - 1] as Deposit;
    after = sql`(${deposits.tx}, ${deposits.logIndex}) > (${last.tx}, ${last.logIndex})`;
  }
  return { screened, hits, held };
}

export async function dailyListUpdate(o: {
  db: Db;
  screener: Screener;
  fetch?: Fetch;
  exploitsPath?: string;
  log?: Log;
}): Promise<{
  ofac: ListUpdate;
  exploits: { ok: true; count: number } | { ok: false; error: string };
  rescreen: { screened: number; hits: number; held: number };
}> {
  const log = o.log ?? (() => {});
  const ofac = await updateOfac(o.db, o.fetch);
  log(
    ofac.ok ? `OFAC: ${ofac.count} addresses (+${ofac.added} -${ofac.removed})` : `OFAC kept: ${ofac.error}`,
  );
  let exploits: { ok: true; count: number } | { ok: false; error: string };
  try {
    const entries = parseExploits(await Bun.file(o.exploitsPath ?? EXPLOITS_PATH).json());
    exploits = { ok: true, count: (await loadExploits(o.db, entries)).count };
  } catch (e) {
    const error = e instanceof Error ? e.message : String(e);
    await logEvent(o.db, { kind: 'list_update', action: 'skipped', detail: { source: 'exploits', error } });
    exploits = { ok: false, error };
  }
  const rescreen = await rescreenAll(o);
  log(`rescreened ${rescreen.screened} deposits: ${rescreen.hits} hits, ${rescreen.held} new holds`);
  return { ofac, exploits, rescreen };
}

/** The worker's loop: list refresh now and daily, deposit screening every `everyMs` (default 30 s). */
export function startScreening(o: {
  db: Db;
  screener: Screener;
  fetch?: Fetch;
  exploitsPath?: string;
  log?: Log;
  onError?: (e: unknown) => void;
  everyMs?: number;
  dailyMs?: number;
}): () => void {
  const log = o.log ?? (() => {});
  const onError = o.onError ?? console.error;
  // One flag for both jobs: they never overlap in this process (the unique index covers other processes).
  let busy = false;
  let dailyWaiting = false;
  const run = async (job: () => Promise<unknown>) => {
    busy = true;
    try {
      await job();
    } catch (e) {
      onError(e);
    } finally {
      busy = false;
    }
    if (dailyWaiting) {
      dailyWaiting = false;
      await daily();
    }
  };
  const pass = async () => {
    if (busy) return;
    await run(async () => {
      const r = await screenNewDeposits(o);
      if (r.hits) log(`${r.screened} deposits screened: ${r.hits} hits, ${r.held} new holds`);
    });
  };
  const daily = async () => {
    if (busy) {
      dailyWaiting = true;
      return;
    }
    await run(() => dailyListUpdate({ ...o, log }));
  };
  void daily().then(pass);
  const t1 = setInterval(pass, o.everyMs ?? 30_000);
  const t2 = setInterval(daily, o.dailyMs ?? 86_400_000);
  return () => {
    clearInterval(t1);
    clearInterval(t2);
  };
}
