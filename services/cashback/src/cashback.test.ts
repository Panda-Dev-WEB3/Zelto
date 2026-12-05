import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { IzipayClient } from '@zelto/cards';
import { cards, cardTxns, cashbackEpochs, cashbackLeaves, cashbackRuns } from '@zelto/db';
import { testDb } from '@zelto/db/testing';
import { issueCardFor, sandboxPayer } from '@zelto/filler';
import { createMock } from '@zelto/izipay-mock';
import { eq } from 'drizzle-orm';
import { type Address, getAddress, type Hex, keccak256, parseUnits, toHex } from 'viem';
import { computeWeek, epochOf, saveRun, weekStartOf } from './engine';
import { buildTree, leafHash, verifyProof } from './merkle';
import { type DistributorPort, expireDue, runWeek } from './publish';
import { syncCardTransactions } from './sync';

const KEY = 'izpk_test_cashback';
const SECRET = 'izps_test_cashback_secret';
const A = getAddress('0x000000000000000000000000000000000000000a') as Address; // tier 0
const B = getAddress('0x000000000000000000000000000000000000000b') as Address; // tier 2
const C = getAddress('0x000000000000000000000000000000000000000c') as Address; // tier 3
const TIERS: Record<string, number> = { [A]: 0, [B]: 2, [C]: 3 };
const tierOf = async (a: Address) => TIERS[getAddress(a)] ?? 0;

let db: Awaited<ReturnType<typeof testDb>>;
let mock: ReturnType<typeof createMock>;
let izipay: IzipayClient;
const cardOf: Record<string, string> = {};

beforeAll(async () => {
  db = await testDb();
  mock = createMock({
    port: 0,
    apiKey: KEY,
    apiSecret: SECRET,
    webhookUrl: 'http://127.0.0.1:9/',
    webhookSecret: 'w',
    stepDelayMs: 1,
  });
  izipay = new IzipayClient({ baseUrl: `${mock.url}/api/v1`, apiKey: KEY, apiSecret: SECRET, sandbox: true });
});
afterAll(async () => {
  mock.stop();
  await db.close();
});

async function spend(account: Address, amount: number, type = 'purchase', status = 'success') {
  const r = await fetch(`${mock.url}/__mock/spend`, {
    method: 'POST',
    body: JSON.stringify({ card_id: cardOf[account], amount, type, status, merchant: 'Shop' }),
  });
  if (!r.ok) throw new Error(await r.text());
}

beforeEach(async () => {
  await db.reset();
  mock.state.reset();
  for (const a of [A, B, C]) {
    const card = await issueCardFor(
      { db: db.db, izipay, payer: sandboxPayer(izipay) },
      { account: a, email: 'x@relay.zelto.test' },
    );
    cardOf[a] = card.providerCardId;
    await db.db.update(cards).set({ status: 'issued' }).where(eq(cards.id, card.cardId)); // webhooks are off here
  }
  // the simulated week: A buys 100 + 50, gets 20 refunded, tops up 500 (never counts) and has a pending 70;
  // B buys 200; C buys 1,000
  await spend(A, 100);
  await spend(A, 50);
  await spend(A, 20, 'refund');
  await spend(A, 500, 'topup');
  await spend(A, 70, 'purchase', 'pending');
  await spend(B, 200);
  await spend(C, 1_000);
  await syncCardTransactions(db.db, izipay);
});

const week = () => {
  const start = weekStartOf(new Date());
  return { start, end: new Date(start.getTime() + 7 * 86_400_000), epoch: epochOf(start) };
};
const compute = (available: bigint) =>
  computeWeek(db.db, {
    epoch: week().epoch,
    weekStart: week().start,
    weekEnd: week().end,
    available,
    tierOf,
  });
const amounts = (r: Awaited<ReturnType<typeof compute>>) =>
  Object.fromEntries(r.leaves.map((l) => [l.address, l.amount]));

describe('cashback engine (simulated week)', () => {
  test('pays the right leaves: spend - refunds, x 1% x tier multiplier', async () => {
    const r = await compute(parseUnits('1000', 6));
    // A: (150 - 20) x 1.00% = 1.30   B: 200 x 1.50% = 3.00   C: 1,000 x 2.00% = 20.00
    expect(amounts(r)).toEqual({ [A]: 1_300_000n, [B]: 3_000_000n, [C]: 20_000_000n });
    expect(r.leaves.find((l) => l.address === A)?.spend).toBe(130_000_000n);
    expect(r.leaves.map((l) => l.rateBps).sort()).toEqual([100, 150, 200]);
    expect(r.totalRaw).toBe(24_300_000n);
    expect(r.total).toBe(24_300_000n);
    expect(r.scalePpm).toBe(1_000_000);
    for (const l of r.leaves)
      expect(verifyProof(l.proof, r.root as Hex, leafHash(r.epoch, l.address, l.amount))).toBe(true);
    expect(r.csv.split('\n')[0]).toBe('epoch,account,amount_usdc,spend_usd,tier,rate_bps');
  });

  test('scales everyone pro rata when the pool is short, never overdrawing it', async () => {
    const r = await compute(parseUnits('12.15', 6)); // half of 24.30
    expect(amounts(r)).toEqual({ [A]: 650_000n, [B]: 1_500_000n, [C]: 10_000_000n });
    expect(r.scalePpm).toBe(500_000);
    expect(r.total).toBeLessThanOrEqual(parseUnits('12.15', 6));

    const odd = await compute(7_000_001n); // an awkward pool: amounts round down, the sum stays within it
    expect(odd.total).toBeLessThanOrEqual(7_000_001n);
    const raw: Record<string, bigint> = { [A]: 1_300_000n, [B]: 3_000_000n, [C]: 20_000_000n };
    expect(amounts(odd)).toEqual(
      Object.fromEntries(Object.entries(raw).map(([k, v]) => [k, (v * 7_000_001n) / 24_300_000n])),
    );
  });

  test('drops leaves below one cent after scaling', async () => {
    const r = await compute(100_000n); // $0.10 pool: A would get 0.0053 -> dropped
    expect(r.leaves.find((l) => l.address === A)).toBeUndefined();
    expect(r.total).toBeLessThanOrEqual(100_000n);
  });

  test('transactions outside the week are ignored', async () => {
    const [cardA] = await db.db
      .select()
      .from(cards)
      .where(eq(cards.providerCardId, cardOf[A] as string));
    await db.db.insert(cardTxns).values({
      id: 'old-1',
      cardId: cardA?.id as string,
      at: new Date(week().start.getTime() - 1),
      type: 'purchase',
      isCredit: false,
      amount: '999',
      currency: 'USD',
      status: 'success',
    });
    expect(amounts(await compute(parseUnits('1000', 6)))[A]).toBe(1_300_000n);
  });

  test('saves the run and its leaves with proofs', async () => {
    const r = await compute(parseUnits('1000', 6));
    await saveRun(db.db, r);
    const [run] = await db.db.select().from(cashbackRuns);
    expect(run?.root).toBe(r.root as string);
    expect(run?.total).toBe('24.300000');
    const leaves = await db.db.select().from(cashbackLeaves);
    expect(leaves.length).toBe(3);
    for (const l of leaves) {
      expect(
        verifyProof(
          l.proof as Hex[],
          run?.root as Hex,
          leafHash(r.epoch, l.address as Address, parseUnits(l.amount, 6)),
        ),
      ).toBe(true);
    }
  });

  test('runWeek syncs, computes against the pool, saves and posts', async () => {
    const posted: { epoch: bigint; root: Hex; total: bigint }[] = [];
    const distributor: DistributorPort = {
      available: async () => parseUnits('500', 6),
      post: async (epoch, root, total) => {
        posted.push({ epoch, root, total });
        return keccak256(toHex('post'));
      },
      expire: async () => keccak256(toHex('expire')),
    };
    const w = week();
    const r = await runWeek({ db: db.db, izipay, distributor, tierOf }, { window: w });
    expect(posted).toEqual([{ epoch: w.epoch, root: r.root as Hex, total: 24_300_000n }]);
    const [run] = await db.db.select().from(cashbackRuns);
    expect(run?.status).toBe('posted');
  });

  test('expireDue expires only posted epochs whose 180-day claim period has ended', async () => {
    const now = new Date('2027-06-01T00:00:00Z');
    const day = 86_400_000;
    const ep = (epoch: bigint, ageDays: number, status: 'posted' | 'vetoed' | 'expired' = 'posted') => ({
      epoch,
      root: '0x00',
      total: '1',
      status,
      postedTx: '0x00',
      claimableAt: new Date(now.getTime() - ageDays * day),
    });
    await db.db.insert(cashbackEpochs).values([ep(1n, 181), ep(2n, 180), ep(3n, 179), ep(4n, 400, 'vetoed')]);
    const expired: bigint[] = [];
    const distributor: DistributorPort = {
      available: async () => 0n,
      post: async () => '0x00',
      expire: async (e) => {
        expired.push(e);
        return '0x00';
      },
    };
    expect(await expireDue(db.db, distributor, now)).toEqual([1n, 2n]);
    expect(expired).toEqual([1n, 2n]);
  });

  test('sync is idempotent', async () => {
    const before = (await db.db.select().from(cardTxns)).length;
    expect((await syncCardTransactions(db.db, izipay)).inserted).toBe(0);
    expect((await db.db.select().from(cardTxns)).length).toBe(before);
  });
});

describe('merkle', () => {
  test('every leaf proves against the root, for odd and even sizes', () => {
    for (let n = 1; n <= 9; n++) {
      const leaves = Array.from({ length: n }, (_, i) => leafHash(1n, A, BigInt(i + 1)));
      const { root, proofs } = buildTree(leaves);
      for (const l of leaves) expect(verifyProof(proofs.get(l) ?? [], root, l)).toBe(true);
      expect(verifyProof(proofs.get(leaves[0] as Hex) ?? [], root, leafHash(1n, A, 999n))).toBe(false);
    }
  });

  test('refuses empty trees and duplicate leaves', () => {
    expect(() => buildTree([])).toThrow('empty');
    const l = leafHash(1n, A, 1n);
    expect(() => buildTree([l, l])).toThrow('duplicate');
  });

  test('week and epoch helpers', () => {
    expect(weekStartOf(new Date('2026-12-05T15:00:00Z')).toISOString()).toBe('2026-11-30T00:00:00.000Z'); // a Saturday
    expect(weekStartOf(new Date('2026-11-30T00:00:00Z')).toISOString()).toBe('2026-11-30T00:00:00.000Z'); // Monday itself
    expect(epochOf(new Date('2026-01-05T00:00:00Z'))).toBe(1n);
    expect(epochOf(new Date('2026-01-12T00:00:00Z'))).toBe(2n);
  });
});
