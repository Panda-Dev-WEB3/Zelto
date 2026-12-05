/**
 * Copies card transactions from the supplier feed into card_txns (idempotent on the supplier transaction id).
 * The feed is newest first; paging stops at the first page that holds only transactions already stored.
 */
import type { IzipayClient } from '@zelto/cards';
import { cards, cardTxns, type Db } from '@zelto/db';
import { eq, inArray } from 'drizzle-orm';

export async function syncCardTransactions(
  db: Db,
  izipay: IzipayClient,
  only?: { cardId: string },
): Promise<{ cards: number; inserted: number }> {
  const list = await db
    .select()
    .from(cards)
    .where(only ? eq(cards.id, only.cardId) : eq(cards.status, 'issued'));
  let inserted = 0;
  for (const card of list) {
    for (let offset = 0; ; offset += 100) {
      const page = await izipay.listTransactions(card.providerCardId, offset);
      if (!page.length) break;
      const known = new Set(
        (
          await db
            .select({ id: cardTxns.id })
            .from(cardTxns)
            .where(
              inArray(
                cardTxns.id,
                page.map((t) => t.transactionId),
              ),
            )
        ).map((r) => r.id),
      );
      const fresh = page.filter((t) => !known.has(t.transactionId));
      if (fresh.length) {
        await db
          .insert(cardTxns)
          .values(
            fresh.map((t) => ({
              id: t.transactionId,
              cardId: card.id,
              at: new Date(t.date),
              type: t.type,
              isCredit: t.isCredit,
              amount: t.amount,
              currency: (t.currency || 'USD').slice(0, 3),
              merchant: t.merchant,
              status: t.status,
            })),
          )
          .onConflictDoNothing();
        inserted += fresh.length;
      }
      if (fresh.length === 0 || page.length < 100) break;
    }
  }
  return { cards: list.length, inserted };
}
