/**
 * Risk hooks for the filler and the keeper (M9a). Structural types only: no dependency on either service.
 *   filler: hold -> skipped; the order's account address listed -> order_hit + hold -> skipped; over the new-account
 *           cap -> velocity event -> skipped (a backstop: the API already refuses above capLeft). Skipped orders
 *           refund at their deadline.
 */
import { accounts, type Db } from '@zelto/db';
import {
  capLeft,
  type EscrowReads,
  isBlocked,
  isHeld,
  logEvent,
  type Screener,
  setHold,
  velocityLeft,
} from '@zelto/risk';
import { eq } from 'drizzle-orm';

export type RiskResult = { ok: true } | { ok: false; reason: string };
type OrderLike = { id: bigint; accountId: string; amount: string; createdAt: Date };

export function fillerRiskCheck(o: { db: Db; screener: Screener; log?: (m: string) => void }) {
  const log = o.log ?? (() => {});
  return async (order: OrderLike): Promise<RiskResult> => {
    const [acct] = await o.db.select().from(accounts).where(eq(accounts.id, order.accountId));
    if (!acct) return { ok: false, reason: 'unknown account' };
    if (await isHeld(o.db, acct.id)) return { ok: false, reason: 'account on hold' };

    const hits = await o.screener.check([acct.address]);
    if (hits.length) {
      await o.db.transaction(async (tx) => {
        const eventId = await logEvent(tx, {
          accountId: acct.id,
          kind: 'order_hit',
          action: 'hold',
          detail: { order: order.id.toString(), address: acct.address.toLowerCase(), lists: hits },
        });
        await setHold(tx, {
          accountId: acct.id,
          reason: `account address listed (${hits.map((h) => h.label).join('; ')})`,
          eventId,
        });
      });
      log(`order ${order.id}: account ${acct.address} is listed: held`);
      return { ok: false, reason: 'account address listed' };
    }

    const left = await velocityLeft(o.db, acct, order.createdAt);
    if (left !== null && left < 0n) {
      await logEvent(o.db, {
        accountId: acct.id,
        kind: 'velocity',
        action: 'skipped',
        detail: { order: order.id.toString(), amount: order.amount, over: (-left).toString() },
      });
      return { ok: false, reason: 'over the new-account daily cap' };
    }
    return { ok: true };
  };
}

/** keeper: held -> skip; last_country blocked -> skip; amount capped by capLeft. */
export function keeperRisk(o: { db: Db; escrow: EscrowReads; blocked: ReadonlySet<string> }) {
  return {
    held: (accountId: string) => isHeld(o.db, accountId),
    capLeft: (a: { id: string; address: string; createdAt: Date }, at: Date) =>
      capLeft({ db: o.db, escrow: o.escrow }, a, at),
    countryBlocked: (country: string | null) => isBlocked(o.blocked, country),
  };
}
