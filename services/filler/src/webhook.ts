/** Ingests izipay webhooks: verify, keep identifiers only, deduplicate by event id, update card status. */
import { parseEvent, verifyWebhook } from '@zelto/cards';
import { cards, type Db, providerEvents } from '@zelto/db';
import { eq } from 'drizzle-orm';

export type IngestResult = { ok: true; duplicate: boolean; type: string } | { ok: false; reason: string };

export async function ingestIzipayWebhook(
  db: Db,
  secret: string,
  rawBody: string,
  signature: string | null,
): Promise<IngestResult> {
  if (!verifyWebhook(secret, rawBody, signature)) return { ok: false, reason: 'invalid signature' };
  let event: ReturnType<typeof parseEvent>;
  try {
    event = parseEvent(rawBody);
  } catch {
    return { ok: false, reason: 'invalid event' };
  }
  const inserted = await db
    .insert(providerEvents)
    .values({
      provider: 'izipay',
      eventId: event.eventId,
      type: event.type,
      providerCardId: event.refs.cardId,
      paymentId: event.refs.paymentId,
      topupId: event.refs.topupId,
      transactionId: event.refs.transactionId,
    })
    .onConflictDoNothing()
    .returning({ id: providerEvents.id });
  if (event.type === 'card.issued' && event.refs.cardId) {
    await db.update(cards).set({ status: 'issued' }).where(eq(cards.providerCardId, event.refs.cardId));
  }
  return { ok: true, duplicate: inserted.length === 0, type: event.type };
}
