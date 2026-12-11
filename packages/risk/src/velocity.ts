/**
 * Reload caps (backend spec §8): a new account may reload $250 per UTC day for its first 7 days; the escrow's own
 * per-account day cap always applies. capLeft = min(escrow day left, new-account left), never below zero.
 */
import { type DbOrTx, reloadOrders } from '@zelto/db';
import { and, eq, gte, inArray, lt, sql } from 'drizzle-orm';
import {
  type Address,
  type Chain,
  getAddress,
  type PublicClient,
  parseAbi,
  parseUnits,
  type Transport,
} from 'viem';

export const NEW_ACCOUNT_DAY_CAP = 250_000_000n; // $250, USDC base units
export const NEW_ACCOUNT_DAYS = 7;
const DAY_MS = 86_400_000;

export const utcDayStart = (at: Date) => new Date(Math.floor(at.getTime() / DAY_MS) * DAY_MS);
/** The escrow's day number (block.timestamp / 1 days). */
export const escrowDay = (at: Date) => BigInt(Math.floor(at.getTime() / DAY_MS));

/** New-account cap left today (negative once over); null once the account is past its first 7 days. */
export function newAccountLeft(createdAt: Date, at: Date, usedToday: bigint): bigint | null {
  if (at.getTime() >= createdAt.getTime() + NEW_ACCOUNT_DAYS * DAY_MS) return null;
  return NEW_ACCOUNT_DAY_CAP - usedToday;
}

/** velocity(account, now) of the design: today's open + filled reloads against the new-account cap. */
export async function velocityLeft(
  db: DbOrTx,
  account: { id: string; createdAt: Date },
  at: Date,
): Promise<bigint | null> {
  if (newAccountLeft(account.createdAt, at, 0n) === null) return null;
  const start = utcDayStart(at);
  const [row] = await db
    .select({ total: sql<string>`coalesce(sum(${reloadOrders.amount}), 0)::text` })
    .from(reloadOrders)
    .where(
      and(
        eq(reloadOrders.accountId, account.id),
        inArray(reloadOrders.status, ['open', 'filled']),
        gte(reloadOrders.createdAt, start),
        lt(reloadOrders.createdAt, new Date(start.getTime() + DAY_MS)),
      ),
    );
  return newAccountLeft(account.createdAt, at, parseUnits(row?.total ?? '0', 6));
}

export type EscrowReads = {
  perAccountDay(): Promise<bigint>;
  accountDayTotal(account: Address, day: bigint): Promise<bigint>;
};

const escrowAbi = parseAbi([
  'struct Config { uint128 minReload; uint128 perReload; uint128 perAccountDay; uint128 globalDay; uint64 timeout; uint16 feeBps; uint16 costBps; uint128 costFlat; }',
  'function config() view returns (Config)',
  'function accountDayTotal(address account, uint256 day) view returns (uint256)',
]);

export function viemEscrowReads(client: PublicClient<Transport, Chain>, escrow: Address): EscrowReads {
  return {
    perAccountDay: async () =>
      (await client.readContract({ address: escrow, abi: escrowAbi, functionName: 'config' })).perAccountDay,
    accountDayTotal: (account, day) =>
      client.readContract({
        address: escrow,
        abi: escrowAbi,
        functionName: 'accountDayTotal',
        args: [account, day],
      }),
  };
}

export function capLeftOf(escrowLeft: bigint, velocity: bigint | null): bigint {
  const e = escrowLeft < 0n ? 0n : escrowLeft;
  if (velocity === null) return e;
  const v = velocity < 0n ? 0n : velocity;
  // biome-ignore lint/complexity/useMathMinMax: Math.min is for numbers, these are bigints
  return v < e ? v : e;
}

export type CapAccount = { id: string; address: string; createdAt: Date };

/** USDC base units the account may still reload on the UTC day of `at`. */
export async function capLeft(
  deps: { db: DbOrTx; escrow: EscrowReads },
  account: CapAccount,
  at: Date,
): Promise<bigint> {
  const [perDay, used, velocity] = await Promise.all([
    deps.escrow.perAccountDay(),
    deps.escrow.accountDayTotal(getAddress(account.address), escrowDay(at)),
    velocityLeft(deps.db, account, at),
  ]);
  return capLeftOf(perDay - used, velocity);
}

/** 250_000_000n -> '250.00' (whole cents, rounded down). */
export function formatUsd(units: bigint): string {
  const cents = units / 10_000n;
  return `${cents / 100n}.${(cents % 100n).toString().padStart(2, '0')}`;
}
