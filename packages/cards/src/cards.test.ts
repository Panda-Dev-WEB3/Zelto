import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { createMock } from '@zelto/izipay-mock';
import { keccak256, toHex } from 'viem';
import {
  cardRefOf,
  centsToDecimal,
  creditedCents,
  decimalToCents,
  IzipayClient,
  invoiceCentsFor,
  ProviderError,
  parseEvent,
  parseExactJson,
  usdcToCents,
  verifyWebhook,
} from './index';

const KEY = 'izpk_test_cards';
const SECRET = 'izps_test_cards_secret';
const HOOK_SECRET = 'whsec_test_cards';

type Hook = { raw: string; sig: string | null };
let hooks: Hook[] = [];
let hookServer: ReturnType<typeof Bun.serve>;
let mock: ReturnType<typeof createMock>;
let client: IzipayClient;

beforeAll(() => {
  hookServer = Bun.serve({
    port: 0,
    hostname: '127.0.0.1',
    fetch: async (req) => {
      hooks.push({ raw: await req.text(), sig: req.headers.get('x-izipay-signature') });
      return new Response('ok');
    },
  });
  mock = createMock({
    port: 0,
    apiKey: KEY,
    apiSecret: SECRET,
    webhookUrl: `http://127.0.0.1:${hookServer.port}/`,
    webhookSecret: HOOK_SECRET,
    stepDelayMs: 20,
    timeoutMs: 1_500,
  });
  client = new IzipayClient({
    baseUrl: `${mock.url}/api/v1`,
    apiKey: KEY,
    apiSecret: SECRET,
    sandbox: true,
    timeoutMs: 800,
  });
});
afterAll(() => {
  mock.stop();
  hookServer.stop(true);
});
beforeEach(() => {
  mock.state.reset();
  hooks = [];
});

const waitFor = async (type: string, n = 1) => {
  for (let i = 0; i < 300; i++) {
    const got = hooks.map((h) => parseEvent(h.raw)).filter((e) => e.type === type);
    if (got.length >= n) return got;
    await Bun.sleep(10);
  }
  throw new Error(`no ${type} webhook`);
};

async function issuedCard() {
  const issued = await client.issueCard({
    clientCardRef: `ref-${crypto.randomUUID()}`,
    email: 'card@relay.zelto.test',
  });
  if (!issued.invoice) throw new Error('no invoice');
  await client.sandboxConfirm(issued.invoice.paymentId);
  await waitFor('card.issued');
  return issued.cardId;
}

describe('pricing (integer cents)', () => {
  test('the smallest invoice that lands the amount exactly', () => {
    for (const x of [500n, 2_000n, 10_000n, 50_000n, 99_999n]) {
      const a = invoiceCentsFor(x);
      expect(creditedCents(a)).toBeGreaterThanOrEqual(x);
      expect(creditedCents(a - 1n)).toBeLessThan(x);
    }
    expect(invoiceCentsFor(10_000n)).toBe(10_485n); // $100 on the card costs a $104.85 invoice
  });

  test('the escrow cost (3.1% + $1.77) always covers the invoice', () => {
    for (let x = 500n; x <= 50_000n; x += 37n) {
      const cost = (x * 310n + 9_999n) / 10_000n + 177n;
      expect(invoiceCentsFor(x)).toBeLessThanOrEqual(x + cost);
    }
  });

  test('conversions', () => {
    expect(usdcToCents(20_000_000n)).toBe(2_000n);
    expect(() => usdcToCents(20_000_001n)).toThrow('sub-cent');
    expect(centsToDecimal(10_485n)).toBe('104.85');
    expect(decimalToCents('104.85')).toBe(10_485n);
    expect(decimalToCents('5')).toBe(500n);
    expect(() => decimalToCents('-1')).toThrow();
  });

  test('money is never parsed as a float', () => {
    expect(parseExactJson('{"a":0.1,"b":"x","c":[1e2]}')).toEqual({ a: '0.1', b: 'x', c: ['1e2'] });
  });
});

describe('izipay client against the sandbox', () => {
  test('issue -> pay -> card.issued -> top-up -> pay -> topup.completed credits the card', async () => {
    const cardId = await issuedCard();
    const before = await client.getCard(cardId);
    expect(before.issueStatus).toBe('issued');
    expect(before.balanceUsd).toBe('0');

    const invoice = invoiceCentsFor(2_000n); // $20.00 on the card
    const top = await client.topup(cardId, centsToDecimal(invoice));
    expect(top.invoice.network).toBe('trc20');
    expect(top.invoice.amountUsd).toBe(centsToDecimal(invoice));
    await client.sandboxConfirm(top.invoice.paymentId);
    const [done] = await waitFor('topup.completed');
    expect(done?.refs.cardId).toBe(cardId);
    expect(done?.refs.transactionId).toBeDefined();

    const after = await client.getCard(cardId);
    expect(decimalToCents(after.balanceUsd)).toBeGreaterThanOrEqual(2_000n);
    expect(decimalToCents(after.balanceUsd)).toBeLessThanOrEqual(2_001n);
    const txs = await client.listTransactions(cardId);
    expect(txs[0]?.transactionId).toBe(done?.refs.transactionId);
    const secrets = await client.getCardSecrets(cardId);
    expect(secrets.number).toMatch(/^\d{4} /);
  });

  test('each top-up call creates a new top-up (izipay is not idempotent): callers must not retry', async () => {
    const cardId = await issuedCard();
    const a = await client.topup(cardId, '10.00');
    const b = await client.topup(cardId, '10.00');
    expect(a.topupId).not.toBe(b.topupId);
  });

  test('errors say whether the request may have had an effect', async () => {
    const cardId = await issuedCard();
    const outcome = (p: Promise<unknown>) =>
      p.then(
        () => 'ok',
        (e) => (e instanceof ProviderError ? e.outcome : `other: ${e}`),
      );
    await fetch(`${mock.url}/__mock/faults`, { method: 'POST', body: JSON.stringify({ faults: ['500'] }) });
    expect(await outcome(client.topup(cardId, '10.00'))).toBe('unknown');
    await fetch(`${mock.url}/__mock/faults`, { method: 'POST', body: JSON.stringify({ faults: ['429'] }) });
    expect(await outcome(client.topup(cardId, '10.00'))).toBe('unknown');
    await fetch(`${mock.url}/__mock/faults`, {
      method: 'POST',
      body: JSON.stringify({ faults: ['timeout'] }),
    });
    expect(await outcome(client.topup(cardId, '10.00'))).toBe('unknown');
    await fetch(`${mock.url}/__mock/faults`, {
      method: 'POST',
      body: JSON.stringify({ faults: ['no-invoice'] }),
    });
    expect(await outcome(client.topup(cardId, '10.00'))).toBe('unknown');
    await fetch(`${mock.url}/__mock/faults`, { method: 'POST', body: JSON.stringify({ faults: [] }) });
    expect(await outcome(client.topup(cardId, '1.00'))).toBe('rejected'); // below izipay's $5 minimum
    expect(await outcome(client.getCard('bad id!'))).toBe('not_sent');
    const wrongKey = new IzipayClient({
      baseUrl: `${mock.url}/api/v1`,
      apiKey: 'x',
      apiSecret: SECRET,
      sandbox: true,
    });
    expect(await outcome(wrongKey.getCard(cardId))).toBe('rejected');
  });

  test('identical requests in the same second still get distinct signatures (izipay rejects replays)', async () => {
    const cardId = await issuedCard();
    const results = await Promise.all([
      client.getCard(cardId),
      client.getCard(cardId),
      client.getCard(cardId),
    ]);
    expect(results.every((c) => c.cardId === cardId)).toBe(true);
  });

  test('sandbox endpoints are refused outside sandbox mode, and sandbox mode never points at izipay.me', async () => {
    const live = new IzipayClient({ baseUrl: `${mock.url}/api/v1`, apiKey: KEY, apiSecret: SECRET });
    expect(live.sandboxConfirm('1')).rejects.toThrow('sandbox');
    expect(
      () =>
        new IzipayClient({
          baseUrl: 'https://izipay.me/api/v1',
          apiKey: KEY,
          apiSecret: SECRET,
          sandbox: true,
        }),
    ).toThrow('sandbox');
  });
});

describe('webhooks', () => {
  test('signature verification and parsing', async () => {
    await issuedCard();
    const [h] = hooks;
    if (!h) throw new Error('no webhook');
    expect(verifyWebhook(HOOK_SECRET, h.raw, h.sig)).toBe(true);
    expect(verifyWebhook(HOOK_SECRET, `${h.raw} `, h.sig)).toBe(false);
    expect(verifyWebhook('other', h.raw, h.sig)).toBe(false);
    expect(verifyWebhook(HOOK_SECRET, h.raw, null)).toBe(false);
    const e = parseEvent(h.raw);
    expect(e.type).toBe('card.paid');
    expect(e.refs.cardId).toMatch(/^card_mock_/);
    expect(() => parseEvent('{"id":"x y","type":"card.paid"}')).toThrow();
  });
});

describe('card ref', () => {
  test('binds card id, account and salt; the card id is not recoverable', () => {
    const salt = keccak256(toHex('salt'));
    const a = cardRefOf('card_1', '0x0000000000000000000000000000000000000001', salt);
    expect(a).toMatch(/^0x[0-9a-f]{64}$/);
    expect(cardRefOf('card_2', '0x0000000000000000000000000000000000000001', salt)).not.toBe(a);
    expect(cardRefOf('card_1', '0x0000000000000000000000000000000000000002', salt)).not.toBe(a);
  });
});
