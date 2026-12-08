/**
 * izipay business API client (https://izipay.me/api/v1). Wire protocol as integrated in Spindle (MIT):
 * Bearer API key + `x-timestamp` + `x-signature` = hex HMAC-SHA256(`${ts}\n${METHOD}\n${pathWithQuery}\n${body}`),
 * a ±5 minute window, no signature reuse, and a `{ success, data }` envelope.
 *
 * Every failure says whether the request may have had an effect:
 *   not_sent  nothing left this process
 *   rejected  izipay answered 4xx: nothing happened
 *   unknown   429 / 5xx / timeout / garbled answer: it may or may not have happened
 * Nothing is retried here. izipay ignores idempotency keys on top-ups (each POST creates a new top-up and a new
 * invoice), so a blind retry could pay twice: callers decide, and the filler never retries a top-up.
 */
import { createHmac } from 'node:crypto';

export type Outcome = 'not_sent' | 'rejected' | 'unknown';

export class ProviderError extends Error {
  constructor(
    readonly outcome: Outcome,
    readonly reason: string,
    readonly status?: number,
  ) {
    super(`izipay ${outcome}: ${reason}${status ? ` (HTTP ${status})` : ''}`);
  }
}

export type IzipayConfig = {
  baseUrl: string;
  apiKey: string;
  apiSecret: string;
  timeoutMs?: number;
  /** Allow the mock's sandbox endpoints (never against izipay.me). */
  sandbox?: boolean;
};

/** A payment invoice izipay returns for card issue and top-up: pay `payAmount` of `payCurrency` to `payAddress`. */
export type Invoice = {
  paymentId: string;
  payAddress: string;
  payAmount: string;
  payCurrency: string;
  network: string;
  amountUsd: string;
  expiresAt: string;
};

export type Card = {
  cardId: string;
  clientCardRef: string;
  issueStatus: string;
  balanceUsd: string;
  pendingTopupUsd: string;
  isFrozen: boolean;
  last4: string | null;
};

export type CardSecrets = { number: string; exp: string; cvv: string };

export type Transaction = {
  transactionId: string;
  type: string;
  status: string;
  amount: string;
  currency: string;
  isCredit: boolean;
  merchant: string | null;
  date: string;
};

export const signRequest = (secret: string, timestamp: string, method: string, path: string, body: string) =>
  createHmac('sha256', secret).update(`${timestamp}\n${method}\n${path}\n${body}`).digest('hex');

/** JSON.parse with every number kept as its decimal string (money must not pass through floats). */
export function parseExactJson(raw: string): unknown {
  return JSON.parse(
    raw.replace(/"(?:[^"\\]|\\.)*"|-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?/g, (t) =>
      t.startsWith('"') ? t : JSON.stringify(t),
    ),
  );
}

const rec = (v: unknown): Record<string, unknown> =>
  v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
const s = (v: unknown): string =>
  typeof v === 'string' ? v : v === null || v === undefined ? '' : String(v);
const sOrNull = (v: unknown): string | null => (v === null || v === undefined || v === '' ? null : String(v));
const ID = /^[A-Za-z0-9_.:-]{1,128}$/;

function invoiceOf(v: unknown): Invoice | null {
  const p = rec(v);
  if (!p.payment_id || !p.pay_address) return null;
  return {
    paymentId: s(p.payment_id),
    payAddress: s(p.pay_address),
    payAmount: s(p.pay_amount),
    payCurrency: s(p.pay_currency),
    network: s(p.network),
    amountUsd: s(p.amount_usd),
    expiresAt: s(p.expires_at),
  };
}

export class IzipayClient {
  private readonly base: URL;
  private readonly usedSignatures = new Map<string, number>();

  constructor(private readonly cfg: IzipayConfig) {
    this.base = new URL(cfg.baseUrl);
    const live = this.base.origin === 'https://izipay.me';
    if (cfg.sandbox && live) throw new Error('sandbox mode must not point at izipay.me');
    if (!cfg.apiKey || !cfg.apiSecret) throw new Error('izipay API key and secret are required');
  }

  /** True against the mock / sandbox: cards issued here cannot pay anywhere. */
  get sandbox(): boolean {
    return !!this.cfg.sandbox;
  }

  private async request(
    method: 'GET' | 'POST',
    path: string,
    body?: Record<string, unknown>,
  ): Promise<unknown> {
    const prefix = this.base.pathname.replace(/\/+$/, '');
    const signedPath = `${prefix}${path}`;
    const raw = method === 'POST' ? JSON.stringify(body ?? {}) : '';
    let timestamp: string;
    let signature: string;
    try {
      // izipay rejects a signature it has seen in the last 5 minutes: never produce the same one twice.
      for (;;) {
        timestamp = Math.floor(Date.now() / 1000).toString();
        signature = signRequest(this.cfg.apiSecret, timestamp, method, signedPath, raw);
        const now = Date.now();
        for (const [k, at] of this.usedSignatures) if (now - at > 305_000) this.usedSignatures.delete(k);
        if (!this.usedSignatures.has(signature)) break;
        await Bun.sleep(1_000 - (now % 1_000) + 5);
      }
      this.usedSignatures.set(signature, Date.now());
    } catch {
      throw new ProviderError('not_sent', 'signing failed');
    }

    let response: Response;
    try {
      response = await fetch(`${this.base.origin}${signedPath}`, {
        method,
        body: method === 'POST' ? raw : undefined,
        headers: {
          authorization: `Bearer ${this.cfg.apiKey}`,
          'content-type': 'application/json',
          'x-timestamp': timestamp,
          'x-signature': signature,
        },
        signal: AbortSignal.timeout(this.cfg.timeoutMs ?? 12_000),
        redirect: 'error',
      });
    } catch {
      throw new ProviderError('unknown', 'no response'); // the request may have reached izipay
    }
    if (!response.ok) {
      await response.body?.cancel();
      const rejected = [400, 401, 403, 404, 409, 422].includes(response.status);
      throw new ProviderError(
        rejected ? 'rejected' : 'unknown',
        response.status === 429 ? 'rate limited' : 'http error',
        response.status,
      );
    }
    let envelope: Record<string, unknown>;
    try {
      const text = await response.text();
      if (text.length > 1_000_000) throw new Error('too large');
      envelope = rec(parseExactJson(text));
    } catch {
      throw new ProviderError('unknown', 'invalid response');
    }
    if (envelope.success !== true || !('data' in envelope))
      throw new ProviderError('unknown', 'invalid response');
    return envelope.data;
  }

  private cardPath(cardId: string) {
    if (!ID.test(cardId)) throw new ProviderError('not_sent', 'invalid card id');
    return `/cards/${cardId}`;
  }

  /** Orders a card. Returns the issue invoice (pay it, then wait for `card.issued`). */
  async issueCard(input: {
    clientCardRef: string;
    email: string;
    alias?: string;
    cardType?: string;
    payCurrency?: string;
  }): Promise<{ cardId: string; issueStatus: string; invoice: Invoice | null }> {
    const d = rec(
      await this.request('POST', '/cards/issue', {
        client_card_ref: input.clientCardRef,
        cardholder_email: input.email,
        ...(input.alias ? { cardholder_alias: input.alias } : {}),
        card_type: input.cardType ?? 'mastercard',
        pay_currency: input.payCurrency ?? 'usdtbsc',
      }),
    );
    if (!d.card_id) throw new ProviderError('unknown', 'invalid response');
    return { cardId: s(d.card_id), issueStatus: s(d.issue_status), invoice: invoiceOf(d.payment) };
  }

  /**
   * Requests a top-up of `amountUsd` (decimal string). Returns its invoice. NOT idempotent at izipay: every call
   * creates a new top-up; never call it twice for the same reload.
   */
  async topup(cardId: string, amountUsd: string): Promise<{ topupId: string; invoice: Invoice }> {
    const d = rec(await this.request('POST', `${this.cardPath(cardId)}/topup`, { amount_usd: amountUsd }));
    const invoice = invoiceOf(d.payment);
    if (!d.topup_id || !invoice) throw new ProviderError('unknown', 'top-up without invoice');
    return { topupId: s(d.topup_id), invoice };
  }

  async getCard(cardId: string): Promise<Card> {
    const d = rec(await this.request('GET', this.cardPath(cardId)));
    const c = rec(d.card);
    return {
      cardId: s(d.card_id),
      clientCardRef: s(d.client_card_ref),
      issueStatus: s(d.issue_status),
      balanceUsd: s(c.balance ?? d.balance),
      pendingTopupUsd: s(c.pending_topup ?? d.pending_topup),
      isFrozen: (c.is_frozen ?? d.is_frozen) === true,
      last4: sOrNull(c.last4 ?? d.last4),
    };
  }

  /** PAN, expiry and CVV, fetched live on demand. Never store or log the result (spec §2, PCI). */
  async getCardSecrets(cardId: string): Promise<CardSecrets> {
    const d = rec(await this.request('GET', `${this.cardPath(cardId)}?live=1`));
    const c = rec(d.card);
    if (!c.number || !c.exp || !c.cvv) throw new ProviderError('unknown', 'card secrets unavailable');
    return { number: s(c.number), exp: s(c.exp), cvv: s(c.cvv) };
  }

  async listTransactions(cardId: string, offset = 0): Promise<Transaction[]> {
    const d = rec(
      await this.request('GET', `${this.cardPath(cardId)}/transactions?limit=100&offset=${offset}`),
    );
    const list = Array.isArray(d.transactions) ? d.transactions : [];
    return list.map((t) => {
      const x = rec(t);
      return {
        transactionId: s(x.transaction_id),
        type: s(x.type),
        status: s(x.status),
        amount: s(x.amount),
        currency: s(x.currency),
        isCredit: x.is_credit === true,
        merchant: sOrNull(x.merchant),
        date: s(x.date),
      };
    });
  }

  /** Mock only: marks an invoice paid (stands in for the on-chain payment). */
  async sandboxConfirm(paymentId: string): Promise<{ status: string }> {
    if (!this.cfg.sandbox) throw new ProviderError('not_sent', 'sandbox endpoint outside sandbox mode');
    const d = rec(await this.request('POST', '/sandbox/confirm', { payment_id: paymentId }));
    return { status: s(d.status) };
  }
}
