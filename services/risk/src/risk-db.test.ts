import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { accounts, reloadOrders, riskEvents, riskHolds, screenList } from '@zelto/db';
import { testDb } from '@zelto/db/testing';
import {
  capLeft,
  clearHold,
  isHeld,
  listScreener,
  loadExploits,
  logEvent,
  NEW_ACCOUNT_DAY_CAP,
  openHolds,
  replaceList,
  setHold,
  updateOfac,
  velocityLeft,
} from '@zelto/risk';
import { asc, eq } from 'drizzle-orm';
import { keccak256, toHex } from 'viem';
import { ALICE, CLEAN, LISTED, sdn, serve } from './fixtures';
import { fillerRiskCheck, keeperRisk } from './hook';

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

const account = async (address: string = ALICE, createdAt = new Date()) => {
  const [a] = await db.db.insert(accounts).values({ address, createdAt }).returning();
  return a as typeof accounts.$inferSelect;
};
let nextOrder = 1n;
const order = async (
  accountId: string,
  amount: string,
  status: 'open' | 'filled' | 'refunded',
  createdAt: Date,
) => {
  const id = nextOrder++;
  await db.db.insert(reloadOrders).values({
    id,
    accountId,
    cardRef: '0x01',
    amount,
    cost: '0',
    fee: '0',
    status,
    openedTx: keccak256(toHex(`order-${id}`)),
    openedBlock: 1n,
    deadline: new Date(createdAt.getTime() + 900_000),
    createdAt,
  });
  return { id, accountId, amount, createdAt };
};

describe('screening lists', () => {
  test('updateOfac replaces the ofac rows, honours removals; a failure or an empty parse keeps the list', async () => {
    expect(await updateOfac(db.db, serve(sdn([LISTED, CLEAN])))).toEqual({
      ok: true,
      count: 2,
      added: 2,
      removed: 0,
    });
    expect(await updateOfac(db.db, serve(sdn([LISTED])))).toEqual({
      ok: true,
      count: 1,
      added: 0,
      removed: 1,
    });
    expect((await updateOfac(db.db, serve('down', 503))).ok).toBe(false);
    expect((await updateOfac(db.db, serve(sdn([])))).ok).toBe(false);
    expect((await db.db.select().from(screenList)).map((r) => r.address)).toEqual([LISTED]);
    const events = await db.db.select().from(riskEvents).orderBy(asc(riskEvents.id));
    expect(events.map((e) => `${e.kind}:${e.action}`)).toEqual([
      'list_update:allowed',
      'list_update:allowed',
      'list_update:skipped',
      'list_update:skipped',
    ]);
    const screener = listScreener(db.db);
    expect(await screener.check([LISTED.toUpperCase().replace('0X', '0x'), CLEAN, 'nonsense'])).toEqual([
      { address: LISTED, source: 'ofac', label: 'OFAC SDN: TEST ENTITY (Digital Currency Address - ETH)' },
    ]);
  });

  test('replaceList updates the label of an address already on the list', async () => {
    await replaceList(db.db, 'exploits', [{ address: LISTED, label: 'old label' }]);
    expect(await replaceList(db.db, 'exploits', [{ address: LISTED, label: 'new label' }])).toEqual({
      count: 1,
      added: 0,
      removed: 0,
    });
    expect((await db.db.select().from(screenList)).map((r) => [r.address, r.source, r.label])).toEqual([
      [LISTED, 'exploits', 'new label'],
    ]);
  });

  test('exploit entries load as source "exploits" next to OFAC rows for the same address', async () => {
    await updateOfac(db.db, serve(sdn([LISTED])));
    await loadExploits(db.db, [
      { address: LISTED, label: 'Example exploit', source_url: 'https://example.org/pm' },
    ]);
    const hits = await listScreener(db.db).check([LISTED]);
    expect(hits.map((h) => h.source).sort()).toEqual(['exploits', 'ofac']);
    expect(hits.find((h) => h.source === 'exploits')?.label).toBe('Example exploit (https://example.org/pm)');
    await loadExploits(db.db, []); // the file is authoritative: an emptied file empties the list
    expect((await listScreener(db.db).check([LISTED])).map((h) => h.source)).toEqual(['ofac']);
  });
});

describe('holds', () => {
  test('set, already held, clear, clear again, re-open', async () => {
    const a = await account();
    const e1 = await logEvent(db.db, {
      accountId: a.id,
      kind: 'hold_set',
      action: 'hold',
      detail: { note: 't' },
    });
    expect(await setHold(db.db, { accountId: a.id, reason: 'first', eventId: e1 })).toBe(true);
    expect(await setHold(db.db, { accountId: a.id, reason: 'again', eventId: e1 })).toBe(false);
    expect(await isHeld(db.db, a.id)).toBe(true);
    expect((await openHolds(db.db)).map((h) => [h.address, h.reason])).toEqual([[ALICE, 'first']]);
    expect(await clearHold(db.db, { accountId: a.id, note: 'checked' })).toBe(true);
    expect(await clearHold(db.db, { accountId: a.id, note: 'twice' })).toBe(false);
    expect(await isHeld(db.db, a.id)).toBe(false);
    expect(await openHolds(db.db)).toEqual([]);
    expect(await setHold(db.db, { accountId: a.id, reason: 'reopened', eventId: e1 })).toBe(true);
    expect((await db.db.select().from(riskHolds))[0]).toMatchObject({
      reason: 'reopened',
      clearedAt: null,
      clearedNote: null,
    });
  });
});

describe('velocity and capLeft', () => {
  test('today = open + filled orders of the UTC day; null after 7 days; min with the escrow day left', async () => {
    const now = new Date('2026-12-10T15:00:00Z');
    const a = await account(ALICE, new Date('2026-12-08T09:00:00Z'));
    await order(a.id, '100.000000', 'filled', new Date('2026-12-10T01:00:00Z'));
    await order(a.id, '50.000000', 'open', new Date('2026-12-10T14:00:00Z'));
    await order(a.id, '80.000000', 'refunded', new Date('2026-12-10T10:00:00Z')); // refunds do not count
    await order(a.id, '200.000000', 'filled', new Date('2026-12-09T23:59:59Z')); // yesterday
    expect(await velocityLeft(db.db, a, now)).toBe(NEW_ACCOUNT_DAY_CAP - 150_000_000n);
    expect(await velocityLeft(db.db, a, new Date('2026-12-15T09:00:00Z'))).toBeNull();
    const escrow = (perDay: bigint, used: bigint) => ({
      perAccountDay: async () => perDay,
      accountDayTotal: async () => used,
    });
    expect(await capLeft({ db: db.db, escrow: escrow(1_000_000_000n, 0n) }, a, now)).toBe(100_000_000n);
    expect(await capLeft({ db: db.db, escrow: escrow(1_000_000_000n, 950_000_000n) }, a, now)).toBe(
      50_000_000n,
    );
    expect(await capLeft({ db: db.db, escrow: escrow(1_000_000_000n, 1_200_000_000n) }, a, now)).toBe(0n);
    const later = new Date('2026-12-20T12:00:00Z'); // past the first week: the escrow cap alone
    expect(await capLeft({ db: db.db, escrow: escrow(1_000_000_000n, 300_000_000n) }, a, later)).toBe(
      700_000_000n,
    );
  });
});

describe('filler hook', () => {
  test('hold, listed account address, new-account cap', async () => {
    const now = new Date();
    const a = await account();
    const check = fillerRiskCheck({ db: db.db, screener: listScreener(db.db) });
    const o1 = await order(a.id, '200.000000', 'open', now);
    expect(await check(o1)).toEqual({ ok: true });
    const o2 = await order(a.id, '60.000000', 'open', now); // 260 today > 250
    expect(await check(o2)).toEqual({ ok: false, reason: 'over the new-account daily cap' });
    const [v] = await db.db.select().from(riskEvents).where(eq(riskEvents.kind, 'velocity'));
    expect(v).toMatchObject({ accountId: a.id, action: 'skipped' });

    await db.db
      .insert(screenList)
      .values({ address: ALICE.toLowerCase(), source: 'exploits', label: 'test' });
    expect(await check(o1)).toEqual({ ok: false, reason: 'account address listed' });
    expect(await isHeld(db.db, a.id)).toBe(true);
    const [hit] = await db.db.select().from(riskEvents).where(eq(riskEvents.kind, 'order_hit'));
    expect(hit).toMatchObject({ accountId: a.id, action: 'hold' });
    expect(await check(o1)).toEqual({ ok: false, reason: 'account on hold' });
  });
});

describe('keeper risk', () => {
  test('held, capLeft (new-account cap) and blocked country', async () => {
    const a = await account();
    const risk = keeperRisk({
      db: db.db,
      escrow: { perAccountDay: async () => 1_000_000_000n, accountDayTotal: async () => 0n },
      blocked: new Set(['IR']),
    });
    expect(await risk.held(a.id)).toBe(false);
    const e = await logEvent(db.db, { accountId: a.id, kind: 'hold_set', action: 'hold', detail: {} });
    await setHold(db.db, { accountId: a.id, reason: 'test', eventId: e });
    expect(await risk.held(a.id)).toBe(true);
    await clearHold(db.db, { accountId: a.id, note: 'test' });
    expect(await risk.held(a.id)).toBe(false);
    await order(a.id, '200.000000', 'filled', new Date());
    expect(await risk.capLeft(a, new Date())).toBe(50_000_000n);
    expect(risk.countryBlocked('IR')).toBe(true);
    expect(risk.countryBlocked('US')).toBe(false);
    expect(risk.countryBlocked(null)).toBe(false);
  });
});
