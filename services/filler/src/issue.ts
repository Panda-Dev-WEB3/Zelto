/**
 * Orders a card for an account: izipay issue -> store the card with its on-chain ref -> pay the issue invoice.
 * The card becomes `issued` when the card.issued webhook arrives (see webhook.ts).
 */
import { cardRefOf, type IzipayClient } from '@zelto/cards';
import { accounts, cards, type Db } from '@zelto/db';
import { eq } from 'drizzle-orm';
import { type Address, getAddress, type Hex, keccak256, toHex } from 'viem';
import type { InvoicePayer } from './ports';

export async function issueCardFor(
  deps: { db: Db; izipay: IzipayClient; payer: InvoicePayer },
  input: { account: Address; email: string },
): Promise<{ cardId: string; providerCardId: string; cardRef: Hex }> {
  const address = getAddress(input.account);
  await deps.db.insert(accounts).values({ address }).onConflictDoNothing();
  const [acct] = await deps.db.select().from(accounts).where(eq(accounts.address, address));
  if (!acct) throw new Error('account row missing');
  const [existing] = await deps.db.select().from(cards).where(eq(cards.accountId, acct.id));
  if (existing) throw new Error('account already has a card');

  // client_card_ref is izipay's dedupe key: a retried issue for the same account returns the same card.
  const issued = await deps.izipay.issueCard({ clientCardRef: `zelto-${acct.id}`, email: input.email });
  const salt = keccak256(toHex(crypto.getRandomValues(new Uint8Array(32))));
  const cardRef = cardRefOf(issued.cardId, address, salt);
  const [row] = await deps.db
    .insert(cards)
    .values({
      accountId: acct.id,
      provider: 'izipay',
      providerCardId: issued.cardId,
      cardRef,
      salt,
      status: issued.issueStatus === 'issued' ? 'issued' : 'pending_payment',
    })
    .returning({ id: cards.id });
  if (!row) throw new Error('card insert failed');
  if (issued.invoice) await deps.payer.pay(issued.invoice);
  return { cardId: row.id, providerCardId: issued.cardId, cardRef };
}
