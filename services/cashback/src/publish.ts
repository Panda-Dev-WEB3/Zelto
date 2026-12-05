/** Posting computed epochs to CashbackDistributor, expiring old ones, and the weekly run that ties it together. */
import type { IzipayClient } from '@zelto/cards';
import { cashbackEpochs, cashbackRuns, type Db } from '@zelto/db';
import { and, eq, lte } from 'drizzle-orm';
import {
  type Account,
  type Address,
  type Chain,
  type Hex,
  type PublicClient,
  parseAbi,
  parseUnits,
  type Transport,
  type WalletClient,
} from 'viem';
import { type CashbackConfig, computeWeek, epochOf, saveRun, type WeekResult, weekStartOf } from './engine';
import { syncCardTransactions } from './sync';

export const CLAIM_PERIOD_MS = 180 * 86_400_000;

const distributorAbi = parseAbi([
  'function available() view returns (uint256)',
  'function post(uint256 epoch, bytes32 root, uint256 total)',
  'function expire(uint256 epoch)',
]);
const stakingAbi = parseAbi(['function tierOf(address account) view returns (uint8)']);

export interface DistributorPort {
  available(): Promise<bigint>;
  post(epoch: bigint, root: Hex, total: bigint): Promise<Hex>;
  expire(epoch: bigint): Promise<Hex>;
}

export function viemDistributor(
  publicClient: PublicClient<Transport, Chain>,
  publisher: WalletClient<Transport, Chain, Account>,
  address: Address,
): DistributorPort {
  const send = async (functionName: 'post' | 'expire', args: readonly unknown[]) => {
    const { request } = await publicClient.simulateContract({
      account: publisher.account,
      address,
      abi: distributorAbi,
      functionName,
      args: args as never,
    });
    const hash = await publisher.writeContract(request);
    const r = await publicClient.waitForTransactionReceipt({ hash, pollingInterval: 100 });
    if (r.status !== 'success') throw new Error(`${functionName} reverted: ${hash}`);
    return hash;
  };
  return {
    available: () => publicClient.readContract({ address, abi: distributorAbi, functionName: 'available' }),
    post: (epoch, root, total) => send('post', [epoch, root, total]),
    expire: (epoch) => send('expire', [epoch]),
  };
}

/** Tier 0-3 from ZELTStaking (0 if the token is not set or the stake is not locked). */
export const stakingTiers =
  (publicClient: PublicClient<Transport, Chain>, staking: Address) =>
  async (account: Address): Promise<number> =>
    Number(
      await publicClient.readContract({
        address: staking,
        abi: stakingAbi,
        functionName: 'tierOf',
        args: [account],
      }),
    );

export async function publishRun(db: Db, distributor: DistributorPort, epoch: bigint): Promise<Hex> {
  const [run] = await db.select().from(cashbackRuns).where(eq(cashbackRuns.epoch, epoch));
  if (!run) throw new Error(`no run for epoch ${epoch}`);
  if (run.status === 'posted' && run.postTx) return run.postTx as Hex;
  const total = parseUnits(run.total, 6); // exact: the stored decimal has 6 places
  const hash = await distributor.post(epoch, run.root as Hex, total);
  await db.update(cashbackRuns).set({ status: 'posted', postTx: hash }).where(eq(cashbackRuns.epoch, epoch));
  return hash;
}

/** Sends expire(epoch) for posted epochs whose 180-day claim period has ended (their rest returns to the pool). */
export async function expireDue(db: Db, distributor: DistributorPort, now: Date): Promise<bigint[]> {
  const due = await db
    .select({ epoch: cashbackEpochs.epoch })
    .from(cashbackEpochs)
    .where(
      and(
        eq(cashbackEpochs.status, 'posted'),
        lte(cashbackEpochs.claimableAt, new Date(now.getTime() - CLAIM_PERIOD_MS)),
      ),
    );
  const done: bigint[] = [];
  for (const { epoch } of due) {
    await distributor.expire(epoch);
    done.push(epoch);
  }
  return done;
}

/**
 * The weekly job (Monday 00:00 UTC for the week that just ended): sync the feed, compute against the pool, save,
 * post. `window` overrides the week (tests, catch-up). Returns the result (root null if no account qualified for cashback).
 */
export async function runWeek(
  deps: {
    db: Db;
    izipay: IzipayClient;
    distributor: DistributorPort;
    tierOf: (a: Address) => Promise<number>;
  },
  p: { now?: Date; window?: { start: Date; end: Date; epoch: bigint }; config?: CashbackConfig } = {},
): Promise<WeekResult & { postTx: Hex | null }> {
  const now = p.now ?? new Date();
  const lastWeek = new Date(weekStartOf(now).getTime() - 7 * 86_400_000);
  const window = p.window ?? {
    start: lastWeek,
    end: new Date(lastWeek.getTime() + 7 * 86_400_000),
    epoch: epochOf(lastWeek),
  };
  await syncCardTransactions(deps.db, deps.izipay);
  const result = await computeWeek(deps.db, {
    epoch: window.epoch,
    weekStart: window.start,
    weekEnd: window.end,
    available: await deps.distributor.available(),
    tierOf: deps.tierOf,
    config: p.config,
  });
  if (!result.root) return { ...result, postTx: null };
  await saveRun(deps.db, result);
  return { ...result, postTx: await publishRun(deps.db, deps.distributor, window.epoch) };
}
