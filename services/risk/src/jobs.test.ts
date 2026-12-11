import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { accounts, chainLogs, deposits, riskEvents, riskHolds } from '@zelto/db';
import { testDb } from '@zelto/db/testing';
import { clearHold, isHeld, listScreener, parseExploits, updateOfac } from '@zelto/risk';
import { eq, sql } from 'drizzle-orm';
import { getAddress, keccak256, toHex } from 'viem';
import { ALICE, CLEAN, LISTED, sdn, serve } from './fixtures';
import {
  dailyListUpdate,
  EXPLOITS_PATH,
  rescreenAll,
  screenDeposits,
  screenNewDeposits,
  syncDeposits,
} from './jobs';

let db: Awaited<ReturnType<typeof testDb>>;
beforeAll(async () => {
  db = await testDb();
});
afterAll(async () => {
  await db.close();
});
beforeEach(async () => {
  await db.reset();
});

const account = async () => {
  const [a] = await db.db.insert(accounts).values({ address: ALICE }).returning();
  return a as typeof accounts.$inferSelect;
};
/** A USDC Transfer as the indexer stores it in chain_logs. */
const transferLog = (n: number, from: string, to: string, value: bigint) =>
  db.db.insert(chainLogs).values({
    chainId: 31337,
    blockNumber: BigInt(100 + n),
    blockHash: keccak256(toHex(`block-${n}`)),
    blockTime: new Date(),
    txHash: keccak256(toHex(`tx-${n}`)),
    logIndex: 0,
    address: getAddress(`0x${'a1'.repeat(19)}a2`),
    contract: 'usdc',
    event: 'Transfer',
    args: { from: getAddress(from), to: getAddress(to), value: value.toString() },
  });

describe('deposit screening', () => {
  test('a deposit from a listed sender holds the account once; a cleared hold stays cleared for it', async () => {
    const a = await account();
    await updateOfac(db.db, serve(sdn([LISTED])));
    await transferLog(1, LISTED, ALICE, 5_000_000n);
    await transferLog(2, CLEAN, ALICE, 7_000_000n);
    await transferLog(3, LISTED, `0x${'99'.repeat(20)}`, 1n); // not a Zelto account
    const screener = listScreener(db.db);
    expect(await screenNewDeposits({ db: db.db, screener })).toEqual({ screened: 2, hits: 1, held: 1 });
    expect(await screenNewDeposits({ db: db.db, screener })).toEqual({ screened: 0, hits: 0, held: 0 });
    const hits = await db.db.select().from(riskEvents).where(eq(riskEvents.kind, 'deposit_hit'));
    expect(hits).toEqual([expect.objectContaining({ accountId: a.id, action: 'hold' })]);
    expect(await isHeld(db.db, a.id)).toBe(true);

    await clearHold(db.db, { accountId: a.id, note: 'reviewed' });
    expect((await rescreenAll({ db: db.db, screener })).held).toBe(0); // same deposit: not held again
    expect(await isHeld(db.db, a.id)).toBe(false);

    await transferLog(4, LISTED, ALICE, 1_000_000n); // a new deposit from the same sender
    expect((await screenNewDeposits({ db: db.db, screener })).held).toBe(1);
  });

  test('a transfer received before the account existed is screened once the account appears', async () => {
    await updateOfac(db.db, serve(sdn([LISTED])));
    await transferLog(1, LISTED, ALICE, 5_000_000n);
    expect(await syncDeposits(db.db)).toBe(0);
    const a = await account();
    expect(await syncDeposits(db.db)).toBe(1);
    expect(await syncDeposits(db.db)).toBe(0);
    expect((await screenNewDeposits({ db: db.db, screener: listScreener(db.db) })).held).toBe(1);
    expect(await isHeld(db.db, a.id)).toBe(true);
  });

  test('the daily job refreshes both lists and rescreens old deposits', async () => {
    const a = await account();
    await transferLog(1, LISTED, ALICE, 5_000_000n);
    const screener = listScreener(db.db);
    expect((await screenNewDeposits({ db: db.db, screener })).hits).toBe(0); // not listed yet
    const r = await dailyListUpdate({ db: db.db, screener, fetch: serve(sdn([LISTED])) });
    expect(r.ofac.ok).toBe(true);
    expect(r.exploits).toEqual({ ok: true, count: 0 });
    expect(r.rescreen).toMatchObject({ hits: 1, held: 1 });
    expect(await isHeld(db.db, a.id)).toBe(true);
  });

  test('the shipped exploits.json parses', async () => {
    expect(Array.isArray(parseExploits(await Bun.file(EXPLOITS_PATH).json()))).toBe(true);
  });
});

describe('zero-value transfers', () => {
  test('a zero-value Transfer from a listed address makes no deposit, hit or hold; 1 unit still holds', async () => {
    const a = await account();
    await updateOfac(db.db, serve(sdn([LISTED])));
    const screener = listScreener(db.db);
    await transferLog(1, LISTED, ALICE, 0n);
    expect(await syncDeposits(db.db)).toBe(0);
    expect(await screenNewDeposits({ db: db.db, screener })).toEqual({ screened: 0, hits: 0, held: 0 });
    expect(await db.db.select().from(deposits)).toEqual([]);
    expect(await db.db.select().from(riskEvents).where(eq(riskEvents.kind, 'deposit_hit'))).toEqual([]);
    expect(await isHeld(db.db, a.id)).toBe(false);

    await transferLog(2, LISTED, ALICE, 1n);
    expect((await screenNewDeposits({ db: db.db, screener })).held).toBe(1);
    expect(await isHeld(db.db, a.id)).toBe(true);
  });

  test('screenDeposits ignores an existing zero-value deposit row', async () => {
    const a = await account();
    await updateOfac(db.db, serve(sdn([LISTED])));
    const [d] = await db.db
      .insert(deposits)
      .values({
        tx: keccak256(toHex('zero')),
        logIndex: 0,
        accountId: a.id,
        fromAddr: LISTED.toLowerCase(),
        amount: '0',
        block: 1n,
        at: new Date(),
      })
      .returning();
    const r = await screenDeposits(db.db, listScreener(db.db), [d as typeof deposits.$inferSelect]);
    expect(r).toEqual({ hits: 0, held: 0 });
    expect(await isHeld(db.db, a.id)).toBe(false);
  });
});

describe('concurrency and scope', () => {
  test('overlapping screening and rescreen record one event and one hold per deposit', async () => {
    const a = await account();
    await updateOfac(db.db, serve(sdn([LISTED])));
    await transferLog(1, LISTED, ALICE, 5_000_000n);
    const screener = listScreener(db.db);
    await syncDeposits(db.db);
    const rs = await Promise.all([
      screenNewDeposits({ db: db.db, screener }),
      rescreenAll({ db: db.db, screener }),
      rescreenAll({ db: db.db, screener }),
    ]);
    expect(rs.reduce((n, r) => n + r.held, 0)).toBe(1);
    expect(await db.db.select().from(riskEvents).where(eq(riskEvents.kind, 'deposit_hit'))).toHaveLength(1);
    expect(await db.db.select().from(riskHolds).where(eq(riskHolds.accountId, a.id))).toHaveLength(1);
  });

  test('a second deposit into a held account writes its own event but no second hold', async () => {
    const a = await account();
    await updateOfac(db.db, serve(sdn([LISTED])));
    const screener = listScreener(db.db);
    await transferLog(1, LISTED, ALICE, 5_000_000n);
    expect((await screenNewDeposits({ db: db.db, screener })).held).toBe(1);
    await transferLog(2, LISTED, ALICE, 1_000_000n);
    expect(await screenNewDeposits({ db: db.db, screener })).toEqual({ screened: 1, hits: 1, held: 0 });
    expect(await db.db.select().from(riskEvents).where(eq(riskEvents.kind, 'deposit_hit'))).toHaveLength(2);
    expect(await db.db.select().from(riskHolds).where(eq(riskHolds.accountId, a.id))).toHaveLength(1);
  });

  test('the rescreen touches only listed senders', async () => {
    await account();
    await updateOfac(db.db, serve(sdn([LISTED])));
    await transferLog(1, CLEAN, ALICE, 1_000_000n);
    await transferLog(2, CLEAN, ALICE, 2_000_000n);
    await transferLog(3, LISTED, ALICE, 3_000_000n);
    const r = await rescreenAll({ db: db.db, screener: listScreener(db.db) });
    expect(r).toEqual({ screened: 1, hits: 1, held: 1 });
    expect(await db.db.select().from(deposits)).toHaveLength(3);
  });

  test('the recent backfill skips accounts older than a day', async () => {
    const a = await account();
    await db.db.execute(sql`update accounts set created_at = now() - interval '2 days' where id = ${a.id}`);
    await transferLog(1, CLEAN, ALICE, 1_000_000n);
    expect(await syncDeposits(db.db, { recentOnly: true })).toBe(0);
    expect(await syncDeposits(db.db)).toBe(1);
  });
});
