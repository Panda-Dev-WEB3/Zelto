/** izipay webhooks: `x-izipay-signature` = hex HMAC-SHA256(raw body, webhook secret). */
import { createHmac, timingSafeEqual } from 'node:crypto';
import { parseExactJson } from './izipay';

export function verifyWebhook(
  secret: string,
  rawBody: string,
  signature: string | null | undefined,
): boolean {
  if (!secret || typeof signature !== 'string' || !/^[a-f0-9]{64}$/i.test(signature)) return false;
  const expected = createHmac('sha256', secret).update(rawBody).digest();
  return timingSafeEqual(expected, Buffer.from(signature, 'hex'));
}

export type IzipayEvent = {
  eventId: string;
  type: string;
  created: number | null;
  /** Identifiers only (card, payment, top-up, transaction): no OTP codes or card data are kept. */
  refs: {
    cardId?: string;
    clientCardRef?: string;
    paymentId?: string;
    topupId?: string;
    transactionId?: string;
  };
};

const ID = /^[A-Za-z0-9_.:-]{1,128}$/;

/** Parses a verified webhook body. Throws on anything that is not a well-formed event. */
export function parseEvent(rawBody: string): IzipayEvent {
  const root = parseExactJson(rawBody) as Record<string, unknown>;
  const id = String(root?.id ?? '');
  const type = String(root?.type ?? '');
  if (!ID.test(id) || !/^[a-z][a-z0-9_.]{1,79}$/.test(type)) throw new Error('invalid izipay event');
  const data = (root.data && typeof root.data === 'object' ? root.data : {}) as Record<string, unknown>;
  const pick = (k: string) => {
    const v = data[k];
    return v !== undefined && v !== null && ID.test(String(v)) ? String(v) : undefined;
  };
  const refs = Object.fromEntries(
    Object.entries({
      cardId: pick('card_id'),
      clientCardRef: pick('client_card_ref'),
      paymentId: pick('payment_id'),
      topupId: pick('topup_id'),
      transactionId: pick('transaction_id'),
    }).filter(([, v]) => v !== undefined),
  ) as IzipayEvent['refs'];
  const created = Number(root.created);
  return { eventId: id, type, created: Number.isFinite(created) ? created : null, refs };
}
