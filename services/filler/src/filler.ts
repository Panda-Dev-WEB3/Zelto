/**
 * Filler (backend spec §4): sees an open reload -> risk check -> supplier top-up -> pay the invoice -> wait for the
 * card credit -> escrow.fill. If anything fails it does nothing more and the order refunds itself at the deadline
 * (the refund keeper below sends that refund).
 *
 * Safety rules:
 * - One writer: every tick holds a Postgres advisory lock, and each order is claimed once (card_topups row).
 * - Each step is persisted BEFORE its side effect (requesting, paying). A crash mid-step leaves a state that is
 *   never repeated: it goes to `review`. izipay top-ups are not idempotent, so a top-up is never retried.
 * - One top-up in flight per card, so a `topup.completed` webhook (card + transaction only) maps to one order.
 * - Nothing starts with less than `marginMs` left before the escrow deadline: paying the supplier and then missing
 *   the fill would leave the user refunded AND credited (operator loss). Such cases are flagged `review`.
 * - The supplier invoice must be covered by the order's on-chain cost (cost = what the user paid for it).
 */
import {
  centsToDecimal,
  decimalToCents,
  IZIPAY_MAX_TOPUP_CENTS,
  IZIPAY_MIN_TOPUP_CENTS,
  type IzipayClient,
  invoiceCentsFor,
  ProviderError,
} from '@zelto/cards';
import { accounts, cards, cardTopups, type Db, providerEvents, reloadOrders } from '@zelto/db';
import { and, asc, eq, gte, inArray, lt, ne, sql } from 'drizzle-orm';
import { keccak256, toHex } from 'viem';
import type { EscrowWriter, InvoicePayer } from './ports';

const FILLER_LOCK = 4_663_005; // advisory lock id (any constant shared by all filler processes)
const IN_FLIGHT = ['requesting', 'invoiced', 'paying', 'paid', 'completed'] as const;

export type Order = typeof reloadOrders.$inferSelect;
export type RiskCheck = (order: Order) => Promise<{ ok: true } | { ok: false; reason: string }>;

export type FillerConfig = {
  /** Minimum time left before the escrow deadline to request or pay a top-up (default 10 minutes). */
  marginMs?: number;
  /** Refund expired orders this long after their deadline (default 5 s, so the chain's clock has passed it). */
  refundGraceMs?: number;
  risk?: RiskCheck;
  now?: () => Date;
  log?: (msg: string) => void;
};

export type TickReport = { claimed: number; advanced: number; refunded: number; locked: boolean };

export class Filler {
  private readonly marginMs: number;
  private readonly refundGraceMs: number;
  private readonly risk: RiskCheck;
  private readonly now: () => Date;
  private readonly log: (msg: string) => void;

  constructor(
    private readonly deps: { db: Db; izipay: IzipayClient; payer: InvoicePayer; escrow: EscrowWriter },
    cfg: FillerConfig = {},
  ) {
    this.marginMs = cfg.marginMs ?? 10 * 60_000;
    this.refundGraceMs = cfg.refundGraceMs ?? 5_000;
    this.risk = cfg.risk ?? (async () => ({ ok: true }));
    this.now = cfg.now ?? (() => new Date());
    this.log = cfg.log ?? (() => {});
  }

  /** One pass: claim new orders, advance each one step, refund expired ones. */
  async tick(): Promise<TickReport> {
    const { db } = this.deps;
    return db.transaction(async (lockTx) => {
      const [lock] = await lockTx.execute<{ ok: boolean }>(
        sql`select pg_try_advisory_xact_lock(${FILLER_LOCK}) as ok`,
      );
      if (!lock?.ok) return { claimed: 0, advanced: 0, refunded: 0, locked: false };
      const claimed = await this.claimNew();
      const advanced = await this.advance();
      const refunded = await this.refundExpired();
      return { claimed, advanced, refunded, locked: true };
    });
  }

  private async claimNew(): Promise<number> {
    const rows = await this.deps.db.execute(sql`
      insert into card_topups (order_id, status)
      select o.id, 'claimed' from reload_orders o
      where o.status = 'open' and not exists (select 1 from card_topups t where t.order_id = o.id)
      on conflict do nothing
      returning order_id`);
    return rows.length;
  }

  private async set(orderId: bigint, values: Partial<typeof cardTopups.$inferInsert>) {
    await this.deps.db
      .update(cardTopups)
      .set({ ...values, updatedAt: this.now() })
      .where(eq(cardTopups.orderId, orderId));
  }

  private async advance(): Promise<number> {
    const { db } = this.deps;
    const work = await db
      .select({ t: cardTopups, o: reloadOrders })
      .from(cardTopups)
      .innerJoin(reloadOrders, eq(reloadOrders.id, cardTopups.orderId))
      .where(inArray(cardTopups.status, ['claimed', 'invoiced', 'paid', 'completed']))
      .orderBy(asc(cardTopups.orderId));
    let n = 0;
    for (const { t, o } of work) {
      try {
        if (t.status === 'claimed') await this.start(o);
        else if (t.status === 'invoiced') await this.pay(t, o);
        else if (t.status === 'paid') await this.awaitCredit(t, o);
        else if (t.status === 'completed') await this.fill(t, o);
        n++;
      } catch (e) {
        this.log(`order ${o.id}: ${e instanceof Error ? e.message : String(e)}`);
      }
    }
    return n;
  }

  private timeLeft(o: Order) {
    return o.deadline.getTime() - this.now().getTime();
  }

  /** claimed -> skipped | requesting -> invoiced | failed | review */
  private async start(o: Order) {
    if (o.status !== 'open') return this.set(o.id, { status: 'skipped', note: `order is ${o.status}` });
    const [card] = await this.deps.db.select().from(cards).where(eq(cards.cardRef, o.cardRef));
    if (!card) return this.set(o.id, { status: 'skipped', note: 'unknown card' });
    if (card.status !== 'issued')
      return this.set(o.id, { status: 'skipped', note: `card is ${card.status}` });
    // Zelto-side freeze (izipay cannot freeze a card): never top up a frozen account; the order refunds at its deadline.
    const [acct] = await this.deps.db
      .select({ frozen: accounts.frozen })
      .from(accounts)
      .where(eq(accounts.id, card.accountId));
    if (acct?.frozen) return this.set(o.id, { status: 'skipped', note: 'account frozen' });

    const busy = await this.deps.db
      .select({ id: cardTopups.orderId })
      .from(cardTopups)
      .where(
        and(
          eq(cardTopups.cardId, card.id),
          inArray(cardTopups.status, [...IN_FLIGHT]),
          ne(cardTopups.orderId, o.id),
        ),
      );
    if (busy.length) return; // one top-up per card at a time: try again next tick

    if (this.timeLeft(o) < this.marginMs)
      return this.set(o.id, { status: 'skipped', note: 'too close to deadline' });
    const credit = exactCents(o.amount);
    const cost = decimalToCents(o.cost);
    if (credit === null) return this.set(o.id, { status: 'skipped', note: 'amount has sub-cent precision' });
    const invoice = invoiceCentsFor(credit);
    if (invoice > credit + cost)
      return this.set(o.id, { status: 'skipped', note: 'order cost does not cover supplier' });
    if (invoice < IZIPAY_MIN_TOPUP_CENTS || invoice > IZIPAY_MAX_TOPUP_CENTS) {
      return this.set(o.id, { status: 'skipped', note: 'outside supplier limits' });
    }
    const risk = await this.risk(o);
    if (!risk.ok) return this.set(o.id, { status: 'skipped', note: `risk: ${risk.reason}` });

    await this.set(o.id, {
      status: 'requesting',
      cardId: card.id,
      creditCents: credit,
      invoiceCents: invoice,
    });
    try {
      const top = await this.deps.izipay.topup(card.providerCardId, centsToDecimal(invoice));
      await this.set(o.id, {
        status: 'invoiced',
        topupId: top.topupId,
        paymentId: top.invoice.paymentId,
        invoice: top.invoice,
      });
      this.log(`order ${o.id}: top-up ${top.topupId} invoiced ${centsToDecimal(invoice)} USD`);
    } catch (e) {
      await this.set(o.id, providerFailure(e, 'top-up'));
    }
  }

  /** invoiced -> paying -> paid | failed | review */
  private async pay(t: typeof cardTopups.$inferSelect, o: Order) {
    if (this.timeLeft(o) < this.marginMs) {
      return this.set(o.id, { status: 'failed', note: 'too close to deadline to pay (invoice left unpaid)' });
    }
    await this.set(o.id, { status: 'paying' });
    try {
      const paid = await this.deps.payer.pay(t.invoice as never);
      await this.set(o.id, { status: 'paid', paidAt: this.now(), note: paid.ref });
    } catch (e) {
      await this.set(o.id, providerFailure(e, 'invoice payment'));
    }
  }

  /** paid -> completed (topup.completed seen) | review (deadline passed without credit) */
  private async awaitCredit(t: typeof cardTopups.$inferSelect, o: Order) {
    const [card] = await this.deps.db
      .select()
      .from(cards)
      .where(eq(cards.id, t.cardId as string));
    if (!card || !t.paidAt)
      return this.set(o.id, { status: 'review', note: 'paid top-up without card or time' });
    const used = this.deps.db
      .select({ tx: cardTopups.providerTxId })
      .from(cardTopups)
      .where(and(ne(cardTopups.orderId, o.id), sql`${cardTopups.providerTxId} is not null`));
    const [event] = await this.deps.db
      .select()
      .from(providerEvents)
      .where(
        and(
          eq(providerEvents.type, 'topup.completed'),
          eq(providerEvents.providerCardId, card.providerCardId),
          gte(providerEvents.receivedAt, new Date(t.paidAt.getTime() - 60_000)),
          sql`${providerEvents.transactionId} is not null`,
          sql`${providerEvents.transactionId} not in (${used})`,
        ),
      )
      .orderBy(asc(providerEvents.receivedAt))
      .limit(1);
    if (event?.transactionId) {
      await this.set(o.id, { status: 'completed', providerTxId: event.transactionId });
      return this.fill({ ...t, providerTxId: event.transactionId }, o);
    }
    if (this.timeLeft(o) <= 0) {
      await this.set(o.id, { status: 'review', note: 'invoice paid, card not credited before the deadline' });
    }
  }

  /** completed -> filled | review (credit landed but the fill missed the deadline) */
  private async fill(t: typeof cardTopups.$inferSelect, o: Order) {
    if (!t.providerTxId) return;
    // A fill sent by a filler that crashed before recording it: the chain (via the indexer) already shows it.
    if (o.status === 'filled') return this.set(o.id, { status: 'filled', note: 'fill seen on chain' });
    if (this.timeLeft(o) <= 0) {
      return this.set(o.id, {
        status: 'review',
        note: 'card credited but escrow deadline passed before fill',
      });
    }
    const hash = await this.deps.escrow.fill(o.id, keccak256(toHex(t.providerTxId)));
    await this.set(o.id, { status: 'filled', fillTx: hash });
    this.log(`order ${o.id}: filled in ${hash}`);
  }

  /** Sends refund(id) for open orders past their deadline (anyone may; the filler does it so nobody waits). */
  private async refundExpired(): Promise<number> {
    const { db } = this.deps;
    const cutoff = new Date(this.now().getTime() - this.refundGraceMs);
    const due = await db
      .select({ id: reloadOrders.id, t: cardTopups })
      .from(reloadOrders)
      .leftJoin(cardTopups, eq(cardTopups.orderId, reloadOrders.id))
      .where(and(eq(reloadOrders.status, 'open'), lt(reloadOrders.deadline, cutoff)));
    let n = 0;
    for (const { id, t } of due) {
      try {
        await this.deps.escrow.refund(id);
        n++;
        this.log(`order ${id}: refunded after the deadline`);
        if (t && ['paying', 'paid', 'completed'].includes(t.status)) {
          await this.set(id, { status: 'review', note: `refunded after supplier step ${t.status}` });
        } else if (t && ['claimed', 'requesting', 'invoiced'].includes(t.status)) {
          await this.set(id, { status: 'failed', note: `${t.note ?? ''} refunded at deadline`.trim() });
        }
      } catch (e) {
        this.log(`order ${id}: refund not sent: ${e instanceof Error ? e.message : String(e)}`);
      }
    }
    return n;
  }

  /** Orders that need a person (unknown supplier outcome, or money moved on one side only). */
  review() {
    return this.deps.db.select().from(cardTopups).where(eq(cardTopups.status, 'review'));
  }

  /** Runs `tick` every `intervalMs`. Returns a stop function that resolves when the loop has finished. */
  run(intervalMs = 500, onError: (e: unknown) => void = console.error): () => Promise<void> {
    let stopped = false;
    const loop = async () => {
      while (!stopped) {
        const t0 = Date.now();
        try {
          await this.tick();
        } catch (e) {
          onError(e);
        }
        await Bun.sleep(Math.max(0, intervalMs - (Date.now() - t0)));
      }
    };
    const done = loop();
    return () => {
      stopped = true;
      return done;
    };
  }
}

/** USDC decimal string -> cents, or null if it has sub-cent precision. */
function exactCents(amount: string): bigint | null {
  const [, frac = ''] = amount.split('.');
  if (/[1-9]/.test(frac.slice(2))) return null;
  return decimalToCents(amount);
}

function providerFailure(e: unknown, step: string): Partial<typeof cardTopups.$inferInsert> {
  if (e instanceof ProviderError && (e.outcome === 'not_sent' || e.outcome === 'rejected')) {
    return { status: 'failed', note: `${step} ${e.outcome}: ${e.reason}` };
  }
  const why = e instanceof Error ? e.message : String(e);
  return { status: 'review', note: `${step} outcome unknown: ${why}` };
}
