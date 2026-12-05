/**
 * Weekly cashback (backend spec §7): eligible spend x rate(tier) -> pro-rata within the pool -> Merkle tree -> post.
 *
 * - Eligible spend per account = settled card purchases in the week minus refunds/reversals in the week, floored at 0.
 *   Top-ups and other credits never count (a load-and-unload loop gets no cashback). MCC exclusions apply once the
 *   supplier reports MCCs (izipay's feed has none yet; `excludedMccs` is honoured when present).
 * - rate = baseBps x tier multiplier (tier from ZELTStaking.tierOf at computation time).
 * - If the total exceeds what the distributor can pay (available = balance not owed to earlier epochs), every amount
 *   is scaled by available / total (rounded down), so the pool is never overdrawn; the scale is stored and shown.
 * - Amounts below `minLeaf` are dropped. Cashback is paid only from the pool, never from user balances.
 */
import { accounts, cards, cardTxns, cashbackLeaves, cashbackRuns, type Db } from '@zelto/db';
import { and, eq, gte, inArray, lt } from 'drizzle-orm';
import { type Address, formatUnits, getAddress, type Hex, parseUnits } from 'viem';
import { buildTree, leafHash } from './merkle';

export type CashbackConfig = {
  baseBps: number;
  /** Multiplier per tier 0..3, in bps of the base (10_000 = x1). */
  tierMultBps: readonly [number, number, number, number];
  /** Smallest leaf worth paying (USDC base units). */
  minLeaf: bigint;
  excludedMccs: readonly string[];
};

export const DEFAULT_CASHBACK: CashbackConfig = {
  baseBps: 100, // 1.0% (overview §6)
  tierMultBps: [10_000, 12_500, 15_000, 20_000], // up to 2.0% for tier 3
  minLeaf: 10_000n, // $0.01
  excludedMccs: [],
};

const SETTLED = ['success', 'settled', 'completed'];
const SPEND_TYPES = ['purchase'];
const REFUND_TYPES = ['refund', 'reversal'];

export type Leaf = {
  accountId: string;
  address: Address;
  spend: bigint;
  tier: number;
  rateBps: number;
  amount: bigint;
  hash: Hex;
  proof: Hex[];
};

export type WeekResult = {
  epoch: bigint;
  weekStart: Date;
  weekEnd: Date;
  available: bigint;
  totalRaw: bigint;
  total: bigint;
  scalePpm: number;
  root: Hex | null;
  leaves: Leaf[];
  csv: string;
};

/** Monday 00:00 UTC of the week containing `t`. */
export function weekStartOf(t: Date): Date {
  const d = new Date(Date.UTC(t.getUTCFullYear(), t.getUTCMonth(), t.getUTCDate()));
  const back = (d.getUTCDay() + 6) % 7; // Monday = 0
  return new Date(d.getTime() - back * 86_400_000);
}

/** Epoch number of a week: weeks since Monday 2026-01-05 (epoch 1). Strictly increasing, as the distributor needs. */
export const epochOf = (weekStart: Date) =>
  BigInt(Math.floor((weekStart.getTime() - Date.UTC(2026, 0, 5)) / (7 * 86_400_000)) + 1);

export async function computeWeek(
  db: Db,
  p: {
    epoch: bigint;
    weekStart: Date;
    weekEnd: Date;
    available: bigint;
    tierOf: (account: Address) => Promise<number>;
    config?: CashbackConfig;
  },
): Promise<WeekResult> {
  const cfg = p.config ?? DEFAULT_CASHBACK;
  const rows = await db
    .select({ t: cardTxns, accountId: cards.accountId, address: accounts.address })
    .from(cardTxns)
    .innerJoin(cards, eq(cards.id, cardTxns.cardId))
    .innerJoin(accounts, eq(accounts.id, cards.accountId))
    .where(and(gte(cardTxns.at, p.weekStart), lt(cardTxns.at, p.weekEnd), inArray(cardTxns.status, SETTLED)));

  const byAccount = new Map<string, { address: Address; debit: bigint; refund: bigint }>();
  for (const { t, accountId, address } of rows) {
    if (t.currency !== 'USD') continue;
    if (t.mcc && cfg.excludedMccs.includes(t.mcc)) continue;
    const e = byAccount.get(accountId) ?? { address: getAddress(address), debit: 0n, refund: 0n };
    const units = parseUnits(t.amount, 6);
    if (!t.isCredit && SPEND_TYPES.includes(t.type)) e.debit += units;
    else if (t.isCredit && REFUND_TYPES.includes(t.type)) e.refund += units;
    byAccount.set(accountId, e);
  }

  const raw: Omit<Leaf, 'hash' | 'proof'>[] = [];
  for (const [accountId, e] of byAccount) {
    const spend = e.debit > e.refund ? e.debit - e.refund : 0n;
    if (spend === 0n) continue;
    const tier = Math.max(0, Math.min(3, await p.tierOf(e.address)));
    const rateBps = Math.floor((cfg.baseBps * (cfg.tierMultBps[tier] as number)) / 10_000);
    const amount = (spend * BigInt(rateBps)) / 10_000n;
    if (amount > 0n) raw.push({ accountId, address: e.address, spend, tier, rateBps, amount });
  }

  const totalRaw = raw.reduce((s, l) => s + l.amount, 0n);
  const scaled = totalRaw > p.available;
  const scalePpm = scaled ? Number((p.available * 1_000_000n) / totalRaw) : 1_000_000;
  const kept = raw
    .map((l) => ({ ...l, amount: scaled ? (l.amount * p.available) / totalRaw : l.amount }))
    .filter((l) => l.amount >= cfg.minLeaf)
    .sort((a, b) => (a.address < b.address ? -1 : 1));
  const total = kept.reduce((s, l) => s + l.amount, 0n);

  let root: Hex | null = null;
  let leaves: Leaf[] = [];
  if (kept.length) {
    const hashed = kept.map((l) => ({ ...l, hash: leafHash(p.epoch, l.address, l.amount) }));
    const tree = buildTree(hashed.map((l) => l.hash));
    root = tree.root;
    leaves = hashed.map((l) => ({ ...l, proof: tree.proofs.get(l.hash) ?? [] }));
  }
  const csv = [
    'epoch,account,amount_usdc,spend_usd,tier,rate_bps',
    ...leaves.map(
      (l) =>
        `${p.epoch},${l.address},${formatUnits(l.amount, 6)},${formatUnits(l.spend, 6)},${l.tier},${l.rateBps}`,
    ),
  ].join('\n');
  return {
    epoch: p.epoch,
    weekStart: p.weekStart,
    weekEnd: p.weekEnd,
    available: p.available,
    totalRaw,
    total,
    scalePpm,
    root,
    leaves,
    csv,
  };
}

export async function saveRun(db: Db, r: WeekResult): Promise<void> {
  if (!r.root) throw new Error('nothing to save: no leaves');
  await db.transaction(async (tx) => {
    await tx.insert(cashbackRuns).values({
      epoch: r.epoch,
      weekStart: r.weekStart,
      weekEnd: r.weekEnd,
      poolAvailable: formatUnits(r.available, 6),
      totalRaw: formatUnits(r.totalRaw, 6),
      total: formatUnits(r.total, 6),
      scalePpm: r.scalePpm,
      root: r.root as string,
      leavesCsv: r.csv,
      status: 'built',
    });
    await tx.insert(cashbackLeaves).values(
      r.leaves.map((l) => ({
        epoch: r.epoch,
        accountId: l.accountId,
        address: l.address,
        amount: formatUnits(l.amount, 6),
        spend: formatUnits(l.spend, 6),
        tier: l.tier,
        rateBps: l.rateBps,
        basis: 'spend' as const,
        proof: l.proof,
      })),
    );
  });
}
