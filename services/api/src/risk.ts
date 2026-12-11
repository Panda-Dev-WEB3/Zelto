/**
 * Risk controls in the API (M9a, backend spec §8): reload holds, the new-account cap and the region check by client
 * IP. The client IP is nginx's X-Real-IP, trusted only with TRUST_PROXY=1 (the app port is bound to 127.0.0.1 behind
 * nginx); otherwise the IP is unknown and the region check allows.
 */
import { isIP } from 'node:net';
import { TRPCError } from '@trpc/server';
import { accounts, type Db } from '@zelto/db';
import {
  type CapAccount,
  capLeft,
  formatUsd,
  isBlocked,
  isHeld,
  logEvent,
  viemEscrowReads,
} from '@zelto/risk';
import { and, eq, isNull, lt, or } from 'drizzle-orm';
import { type Address, getAddress } from 'viem';
import type { ApiServices } from './trpc';

export const PAUSED_MESSAGE = 'Reloads are paused on this account. Contact Zelto support.';
export const REGION_MESSAGE = "Card ordering and reloads aren't available in your region.";
export const capMessage = (left: bigint) => `You can reload $${formatUsd(left)} more today.`;
const SEEN_EVERY_MS = 60_000;

/** IP -> ISO country and the blocked set (RISK_BLOCKED_COUNTRIES). */
export type RiskServices = {
  country: (ip: string | null) => string | null;
  blocked: ReadonlySet<string>;
};

type RiskCtx = { auth: { db: Db }; svc: ApiServices; ip?: string | null };

export function clientIp(headers: Headers, trustProxy: boolean): string | null {
  if (!trustProxy) return null;
  const v = headers.get('x-real-ip')?.trim();
  return v && isIP(v) ? v : null;
}

export const countryOf = (svc: ApiServices, ip: string | null | undefined): string | null =>
  svc.risk?.country(ip ?? null) ?? null;

export const regionBlocked = (svc: ApiServices, ip: string | null | undefined): boolean =>
  !!svc.risk && isBlocked(svc.risk.blocked, countryOf(svc, ip));

/** FORBIDDEN when the account is on hold, or when the request comes from a blocked country (logged as geo/refused). */
export async function assertAllowed(ctx: RiskCtx, acct: { id: string }, place: string): Promise<void> {
  if (await isHeld(ctx.auth.db, acct.id)) throw new TRPCError({ code: 'FORBIDDEN', message: PAUSED_MESSAGE });
  const country = countryOf(ctx.svc, ctx.ip);
  if (ctx.svc.risk && isBlocked(ctx.svc.risk.blocked, country)) {
    await logEvent(ctx.auth.db, {
      accountId: acct.id,
      kind: 'geo',
      action: 'refused',
      detail: { place, country },
    });
    throw new TRPCError({ code: 'FORBIDDEN', message: REGION_MESSAGE });
  }
}

/** USDC base units the account may still reload today (escrow per-account day cap, new-account cap). */
export function reloadCapLeft(ctx: RiskCtx, acct: CapAccount, at: Date): Promise<bigint> {
  return capLeft(
    { db: ctx.auth.db, escrow: viemEscrowReads(ctx.svc.publicClient, ctx.svc.deployment.reloadEscrow) },
    acct,
    at,
  );
}

/** Last country and time, for the keeper's region check: one conditional UPDATE, at most once a minute. */
export async function touchSeen(db: Db, address: Address, country: string | null, now: Date): Promise<void> {
  await db
    .update(accounts)
    .set(country ? { lastSeenAt: now, lastCountry: country } : { lastSeenAt: now })
    .where(
      and(
        eq(accounts.address, getAddress(address)),
        or(isNull(accounts.lastSeenAt), lt(accounts.lastSeenAt, new Date(now.getTime() - SEEN_EVERY_MS))),
      ),
    );
}
