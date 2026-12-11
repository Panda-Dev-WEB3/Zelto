/**
 * Projections: how each stored log changes the query tables. One code path for live indexing and for the full
 * rebuild after a reorg, so both always agree.
 */
import {
  accounts,
  cashbackClaims,
  cashbackEpochs,
  type Db,
  deposits,
  fees,
  PROJECTION_TABLES,
  reloadOrders,
  stakes,
} from '@zelto/db';
import { eq, sql } from 'drizzle-orm';
import { formatUnits, getAddress } from 'viem';
import type { LogRow } from './decode';

type Tx = Parameters<Parameters<Db['transaction']>[0]>[0];
type Args = Record<string, string>;

const usdc = (v: string) => formatUnits(BigInt(v), 6);
const zelt = (v: string) => formatUnits(BigInt(v), 18);
const secs = (v: string) => new Date(Number(v) * 1000);

async function accountId(tx: Tx, address: string): Promise<string> {
  const addr = getAddress(address);
  const [row] = await tx
    .insert(accounts)
    .values({ address: addr })
    .onConflictDoUpdate({ target: accounts.address, set: { address: addr } })
    .returning({ id: accounts.id });
  if (!row) throw new Error(`account upsert returned nothing for ${addr}`);
  return row.id;
}

export async function applyLog(tx: Tx, row: LogRow): Promise<void> {
  const a = row.args as Args;
  const key = `${row.contract}.${row.event}`;
  switch (key) {
    case 'reloadEscrow.ReloadOpened': {
      await tx
        .insert(reloadOrders)
        .values({
          id: BigInt(a.id as string),
          accountId: await accountId(tx, a.account as string),
          cardRef: a.cardRef as string,
          amount: usdc(a.amount as string),
          cost: usdc(a.cost as string),
          fee: usdc(a.fee as string),
          status: 'open',
          openedTx: row.txHash,
          openedBlock: row.blockNumber,
          deadline: secs(a.deadline as string),
          createdAt: row.blockTime,
        })
        .onConflictDoNothing();
      return;
    }
    case 'reloadEscrow.ReloadFilled': {
      const id = BigInt(a.id as string);
      const [order] = await tx
        .update(reloadOrders)
        .set({ status: 'filled', providerRefHash: a.providerRefHash as string, settledTx: row.txHash })
        .where(eq(reloadOrders.id, id))
        .returning({ fee: reloadOrders.fee });
      if (order) {
        await tx
          .insert(fees)
          .values({ orderId: id, amount: order.fee, fillTx: row.txHash, at: row.blockTime })
          .onConflictDoNothing();
      }
      return;
    }
    case 'reloadEscrow.ReloadRefunded': {
      await tx
        .update(reloadOrders)
        .set({ status: 'refunded', settledTx: row.txHash })
        .where(eq(reloadOrders.id, BigInt(a.id as string)));
      return;
    }
    case 'numberRegistry.Registered': {
      const id = await accountId(tx, a.account as string);
      await tx
        .update(accounts)
        .set({ number: String(a.number).padStart(8, '0') })
        .where(eq(accounts.id, id));
      return;
    }
    case 'cashbackDistributor.EpochPosted': {
      const values = {
        epoch: BigInt(a.epoch as string),
        root: a.root as string,
        total: usdc(a.total as string),
        claimed: '0',
        status: 'posted' as const,
        postedTx: row.txHash,
        claimableAt: secs(a.claimableAt as string),
      };
      await tx
        .insert(cashbackEpochs)
        .values(values)
        .onConflictDoUpdate({ target: cashbackEpochs.epoch, set: values });
      return;
    }
    case 'cashbackDistributor.EpochVetoed':
    case 'cashbackDistributor.EpochExpired': {
      await tx
        .update(cashbackEpochs)
        .set({ status: row.event === 'EpochVetoed' ? 'vetoed' : 'expired' })
        .where(eq(cashbackEpochs.epoch, BigInt(a.epoch as string)));
      return;
    }
    case 'cashbackDistributor.Claimed': {
      const epoch = BigInt(a.epoch as string);
      const amount = usdc(a.amount as string);
      await tx
        .insert(cashbackClaims)
        .values({
          epoch,
          account: getAddress(a.account as string),
          amount,
          tx: row.txHash,
          at: row.blockTime,
        })
        .onConflictDoNothing();
      await tx
        .update(cashbackEpochs)
        .set({ claimed: sql`${cashbackEpochs.claimed} + ${amount}` })
        .where(eq(cashbackEpochs.epoch, epoch));
      return;
    }
    case 'zeltStaking.Staked': {
      const values = {
        account: getAddress(a.account as string),
        amount: zelt(a.amount as string),
        lockedUntil: secs(a.lockedUntil as string),
        updatedTx: row.txHash,
      };
      await tx.insert(stakes).values(values).onConflictDoUpdate({ target: stakes.account, set: values });
      return;
    }
    case 'zeltStaking.Withdrawn': {
      await tx
        .update(stakes)
        .set({ amount: sql`${stakes.amount} - ${zelt(a.amount as string)}`, updatedTx: row.txHash })
        .where(eq(stakes.account, getAddress(a.account as string)));
      return;
    }
    case 'usdc.Transfer': {
      // A zero-value Transfer is not a deposit: anyone can emit one from any address (transferFrom(x, victim, 0)
      // needs no allowance), which would otherwise put a victim's account on hold.
      if (BigInt(a.value as string) === 0n) return;
      // Only transfers to existing Zelto accounts; never create an account here. Transfers that arrived before the
      // account existed are projected by the risk service's syncDeposits (services/risk/src/jobs.ts).
      const [acct] = await tx
        .select({ id: accounts.id })
        .from(accounts)
        .where(eq(accounts.address, getAddress(a.to as string)));
      if (!acct) return;
      await tx
        .insert(deposits)
        .values({
          tx: row.txHash,
          logIndex: row.logIndex,
          accountId: acct.id,
          fromAddr: (a.from as string).toLowerCase(),
          amount: usdc(a.value as string),
          block: row.blockNumber,
          at: row.blockTime,
        })
        .onConflictDoNothing();
      return;
    }
    default:
      return; // stored in chain_logs only (config, roles, splits, burns, ...)
  }
}

/** Clears every projection table (accounts keep their rows; numbers are re-derived). */
export async function clearProjections(tx: Tx): Promise<void> {
  await tx.execute(sql`truncate ${PROJECTION_TABLES}`);
  await tx.update(accounts).set({ number: null });
}
