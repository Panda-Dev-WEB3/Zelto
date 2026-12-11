import { afterAll, beforeAll, beforeEach, expect, test } from 'bun:test';
import { accounts, autoreloadPolicies, autoreloadRuns, cards } from '@zelto/db';
import { testDb } from '@zelto/db/testing';
import { asc } from 'drizzle-orm';
import { getAddress, keccak256, toHex } from 'viem';
import { Keeper, type KeeperRisk } from './keeper';

const NOW = new Date('2026-12-10T12:00:00Z');
const at = (b: string) => getAddress(`0x${b.repeat(20)}`);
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

/** One active auto-reload: floor $50, target $150, at most $150 per reload; the card holds $10. */
async function policy(lastCountry: string | null = null) {
  const [a] = await db.db
    .insert(accounts)
    .values({ address: at('b2'), lastCountry })
    .returning();
  const [c] = await db.db
    .insert(cards)
    .values({
      accountId: a?.id as string,
      provider: 'izipay',
      providerCardId: 'card_k1',
      cardRef: keccak256(toHex('k1')),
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
    maxPerReload: '150',
    expiresAt: new Date(NOW.getTime() + 30 * 86_400_000),
    permissionId: '0x5a17a710',
    keyNonce: 0,
    sessionKeyAddr: at('5e'),
  });
}

function keeper(risk?: KeeperRisk) {
  const reads: Record<string, () => unknown> = {
    remaining: () => 1_000_000_000n,
    quote: () => [3_000_000n, 1_500_000n, 104_500_000n],
    balanceOf: () => 0n, // not enough USDC: the keeper records the amount and stops before building an operation
  };
  return new Keeper(
    {
      db: db.db,
      izipay: { getCard: async () => ({ balanceUsd: '10.00' }) } as never,
      publicClient: {
        readContract: async ({ functionName }: { functionName: string }) => reads[functionName]?.(),
      } as never,
      bundler: {
        name: 'unused',
        send: async () => {
          throw new Error('no operation expected');
        },
      } as never,
      secret: new Uint8Array(32).fill(9),
      contracts: { reloadEscrow: at('e1'), usdc: at('a1'), autoReloadPolicy: at('a7') },
    },
    { now: () => NOW, risk },
  );
}
const decisions = async () =>
  (await db.db.select().from(autoreloadRuns).orderBy(asc(autoreloadRuns.id))).map(
    (r) => `${r.decision}${r.amountUsd ? ` ${r.amountUsd}` : ''}`,
  );
const allow = (o: Partial<KeeperRisk> = {}): KeeperRisk => ({
  held: async () => false,
  capLeft: async () => 1_000_000_000n,
  countryBlocked: () => false,
  ...o,
});

test('without risk controls: the target gap ($140)', async () => {
  await policy();
  await keeper().tick();
  expect(await decisions()).toEqual(['skip: insufficient account balance 140.000000']);
});

test('a held account is skipped and the skip is logged', async () => {
  await policy();
  await keeper(allow({ held: async () => true })).tick();
  expect(await decisions()).toEqual(['skip: reloads on hold']);
});

test('an account last seen from a blocked country is skipped', async () => {
  await policy('IR');
  await keeper(allow({ countryBlocked: (c) => c === 'IR' })).tick();
  expect(await decisions()).toEqual(['skip: region blocked']);
});

test('the amount is capped by capLeft; nothing left means below the minimum', async () => {
  await policy();
  await keeper(allow({ capLeft: async () => 100_000_000n })).tick();
  await keeper(allow({ capLeft: async () => 0n })).tick();
  expect(await decisions()).toEqual([
    'skip: insufficient account balance 100.000000',
    'skip: below minimum reload 0.000000',
  ]);
});

test('a cap between zero and the minimum reload opens nothing', async () => {
  await policy();
  await keeper(allow({ capLeft: async () => 3_000_000n })).tick();
  expect(await decisions()).toEqual(['skip: below minimum reload 3.000000']);
});
