import { afterAll, beforeAll, expect, test } from 'bun:test';
import { kernelPermissionAbi } from '@zelto/account';
import { accounts, autoreloadPolicies, autoreloadRuns, cards } from '@zelto/db';
import { testDb } from '@zelto/db/testing';
import { desc } from 'drizzle-orm';
import { decodeFunctionData, getAddress, type Hex, keccak256, parseAbi, slice, toHex } from 'viem';
import type { UserOperation } from 'viem/account-abstraction';
import { Keeper } from './keeper';

/**
 * Task 12b: the session key's `open` carries maxTotal = the escrow's quoted total, and the keeper sizes the reload
 * so that this total (cost and fee included) fits maxPerReload and what the policy has left today.
 */
const NOW = new Date('2026-12-10T12:00:00Z');
const at = (b: string) => getAddress(`0x${b.repeat(20)}`);
const openAbi = parseAbi([
  'function open(bytes32 cardRef, uint256 amount, uint256 maxTotal, bytes32 orderRef) returns (uint256)',
]);
let db: Awaited<ReturnType<typeof testDb>>;
// The local database is slow: set up once, and change only maxPerReload per test.
beforeAll(async () => {
  db = await testDb();
  await db.reset();
  await install();
});
afterAll(async () => {
  await db.close();
});

/** One active auto-reload: floor $50, target $150; the card holds $10, so the gap is $140. */
async function install() {
  const [a] = await db.db
    .insert(accounts)
    .values({ address: at('c3') })
    .returning();
  const [c] = await db.db
    .insert(cards)
    .values({
      accountId: a?.id as string,
      provider: 'izipay',
      providerCardId: 'card_t1',
      cardRef: keccak256(toHex('t1')),
      salt: '0x01',
      status: 'issued',
    })
    .returning();
  await db.db.insert(autoreloadPolicies).values({
    accountId: a?.id as string,
    cardId: c?.id as string,
    floor: '50',
    target: '150',
    dailyCap: '300',
    maxPerReload: '160',
    expiresAt: new Date(NOW.getTime() + 30 * 86_400_000),
    permissionId: '0x5a17a710',
    keyNonce: 0,
    sessionKeyAddr: at('5e'),
  });
}
const policy = (maxPerReload: string) => db.db.update(autoreloadPolicies).set({ maxPerReload });

/** The testnet escrow's terms: cost = ceil(3.10 %) + $1.77, fee = ceil(1.50 %). */
const ceilBps = (a: bigint, bps: bigint) => (a * bps + 9_999n) / 10_000n;
const quote = (a: bigint) => {
  const cost = ceilBps(a, 310n) + 1_770_000n;
  const fee = ceilBps(a, 150n);
  return [cost, fee, a + cost + fee] as const;
};

/** Largest whole-cent amount whose quoted total fits `budget` (brute force, for the expectations). */
const bestFit = (budget: bigint, from: bigint) => {
  let a = from - (from % 10_000n);
  while (a > 0n && quote(a)[2] > budget) a -= 10_000n;
  return a;
};

async function run(remaining: bigint) {
  const sent: UserOperation<'0.7'>[] = [];
  const quoted: bigint[] = [];
  const reads: Record<string, (args: readonly unknown[]) => unknown> = {
    remaining: () => remaining,
    quote: ([a]) => {
      quoted.push(a as bigint);
      return quote(a as bigint);
    },
    balanceOf: () => 10_000_000_000n,
    getNonce: () => 0n,
  };
  const keeper = new Keeper(
    {
      db: db.db,
      izipay: { getCard: async () => ({ balanceUsd: '10.00' }) } as never,
      publicClient: {
        chain: { id: 46630 },
        estimateFeesPerGas: async () => ({ maxFeePerGas: 1n, maxPriorityFeePerGas: 1n }),
        readContract: async ({ functionName, args }: { functionName: string; args?: readonly unknown[] }) => {
          const r = reads[functionName];
          if (!r) throw new Error(`unexpected read ${functionName}`);
          return r(args ?? []);
        },
      } as never,
      bundler: {
        name: 'fake',
        send: async (op: UserOperation<'0.7'>) => {
          sent.push(op);
          return { userOpHash: '0x01', txHash: keccak256('0x02'), success: true, actualGasCost: 1n };
        },
      } as never,
      secret: new Uint8Array(32).fill(9),
      contracts: { reloadEscrow: at('e1'), usdc: at('a1'), autoReloadPolicy: at('a7') },
    },
    { now: () => NOW },
  );
  await keeper.tick();
  const [row] = await db.db.select().from(autoreloadRuns).orderBy(desc(autoreloadRuns.id)).limit(1);
  const decision = `${row?.decision} ${row?.amountUsd}`;
  const op = sent[0];
  if (!op) return { decision, quoted };
  const exec = decodeFunctionData({ abi: kernelPermissionAbi, data: op.callData });
  const [, inner] = exec.args as [Hex, Hex];
  expect(getAddress(slice(inner, 0, 20))).toBe(at('e1'));
  const o = decodeFunctionData({ abi: openAbi, data: slice(inner, 52) });
  const [, amount, maxTotal] = o.args;
  return { decision, amount, maxTotal, quoted };
}

test('open carries maxTotal = the quoted total when it fits', async () => {
  await policy('160');
  const r = await run(1_000_000_000n);
  expect(r.decision).toBe('opened 140.000000');
  expect(r.amount).toBe(140_000_000n);
  expect(r.maxTotal).toBe(quote(140_000_000n)[2]); // 140 + 4.34 + 1.77 + 2.10
  expect(r.maxTotal).toBe(148_210_000n);
});

test('the amount shrinks to the best fit: the total, not just the amount, fits maxPerReload', async () => {
  await policy('140');
  const r = await run(1_000_000_000n);
  const best = bestFit(140_000_000n, 140_000_000n);
  expect(best).toBe(132_150_000n);
  expect(r.amount).toBe(best); // not 131.79, where a single cut by the excess lands
  expect(r.maxTotal).toBe(quote(best)[2]);
  expect(r.maxTotal as bigint).toBeLessThanOrEqual(140_000_000n);
  expect(quote(best + 10_000n)[2]).toBeGreaterThan(140_000_000n); // one more cent would not fit
  expect(r.quoted.length).toBeLessThanOrEqual(12); // a short search, not a scan
});

test('the amount shrinks to the best fit for what the policy has left today (it counts totals)', async () => {
  await policy('160');
  const r = await run(100_000_000n);
  const best = bestFit(100_000_000n, 140_000_000n);
  expect(r.decision).toBe(`opened ${(Number(best) / 1e6).toFixed(6)}`);
  expect(r.maxTotal).toBe(quote(best)[2]);
  expect(r.maxTotal as bigint).toBeLessThanOrEqual(100_000_000n);
  expect(quote(best + 10_000n)[2]).toBeGreaterThan(100_000_000n);
});

test('at the advertised floor (maxPerReload $7.00 = quote($5).total) the keeper reloads $5', async () => {
  expect(quote(5_000_000n)[2]).toBe(7_000_000n);
  await policy('7');
  const r = await run(1_000_000_000n);
  expect(r.decision).toBe('opened 5.000000'); // a single cut lands at 4.90, under the minimum
  expect(r.amount).toBe(5_000_000n);
  expect(r.maxTotal).toBe(7_000_000n);
});

test('with $7.00 to $7.09 left today the keeper still reloads (at least $5)', async () => {
  await policy('160');
  const exact = await run(7_000_000n);
  expect(exact.decision).toBe('opened 5.000000');
  expect(exact.maxTotal).toBe(7_000_000n);
  const r = await run(7_040_000n);
  const best = bestFit(7_040_000n, 140_000_000n);
  expect(best).toBe(5_030_000n);
  expect(r.amount).toBe(best);
  expect(r.maxTotal as bigint).toBeLessThanOrEqual(7_040_000n);
});

test('$6.99 left today, under a minimum reload with fees: nothing opens', async () => {
  await policy('160');
  const r = await run(6_990_000n);
  expect(r.decision.startsWith('skip: below minimum reload')).toBe(true);
  expect(r.maxTotal).toBeUndefined();
});

test('a total that only fits below the minimum reload opens nothing', async () => {
  await policy('160');
  const r = await run(6_000_000n);
  expect(r.decision).toBe('skip: below minimum reload 3.950000');
  expect(r.maxTotal).toBeUndefined();
});
