import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { centsToDecimal, decimalToCents, IzipayClient, invoiceCentsFor } from '@zelto/cards';
import { accounts, cards, cardTopups, providerEvents, reloadOrders, riskHolds, screenList } from '@zelto/db';
import { testDb } from '@zelto/db/testing';
import { createMock } from '@zelto/izipay-mock';
import { listScreener, logEvent, setHold } from '@zelto/risk';
import { fillerRiskCheck } from '@zelto/risk-ops';
import { eq } from 'drizzle-orm';
import { type Address, getAddress, type Hex, keccak256, toHex } from 'viem';
import { Filler, type FillerConfig } from './filler';
import { issueCardFor } from './issue';
import { type EscrowWriter, sandboxPayer } from './ports';
import { ingestIzipayWebhook } from './webhook';

const KEY = 'izpk_test_filler';
const SECRET = 'izps_test_filler_secret';
const HOOK = 'whsec_test_filler';
const ALICE = getAddress('0x00000000000000000000000000000000000a11ce') as Address;
const BOB = getAddress('0x0000000000000000000000000000000000000b0b') as Address;

let db: Awaited<ReturnType<typeof testDb>>;
let mock: ReturnType<typeof createMock>;
let hookServer: ReturnType<typeof Bun.serve>;
let izipay: IzipayClient;
let clock: Date;

/** Escrow stand-in: records calls and moves the order the way the indexer would after the transaction. */
class FakeEscrow implements EscrowWriter {
  fills: { id: bigint; ref: Hex }[] = [];
  refunds: bigint[] = [];
  async fill(id: bigint, ref: Hex) {
    this.fills.push({ id, ref });
    await db.db.update(reloadOrders).set({ status: 'filled' }).where(eq(reloadOrders.id, id));
    return `0xf111${id.toString(16).padStart(60, '0')}` as Hex;
  }
  async refund(id: bigint) {
    this.refunds.push(id);
    await db.db.update(reloadOrders).set({ status: 'refunded' }).where(eq(reloadOrders.id, id));
    return `0xdef0${id.toString(16).padStart(60, '0')}` as Hex;
  }
}

let escrow: FakeEscrow;
const filler = (cfg: FillerConfig = {}) =>
  new Filler(
    { db: db.db, izipay, payer: sandboxPayer(izipay), escrow },
    { marginMs: 5 * 60_000, refundGraceMs: 0, now: () => clock, ...cfg },
  );

beforeAll(async () => {
  db = await testDb();
  hookServer = Bun.serve({
    port: 0,
    hostname: '127.0.0.1',
    fetch: async (req) => {
      const r = await ingestIzipayWebhook(
        db.db,
        HOOK,
        await req.text(),
        req.headers.get('x-izipay-signature'),
      );
      return new Response(JSON.stringify(r), { status: r.ok ? 200 : 401 });
    },
  });
  mock = createMock({
    port: 0,
    apiKey: KEY,
    apiSecret: SECRET,
    webhookUrl: `http://127.0.0.1:${hookServer.port}/`,
    webhookSecret: HOOK,
    stepDelayMs: 20,
  });
  izipay = new IzipayClient({ baseUrl: `${mock.url}/api/v1`, apiKey: KEY, apiSecret: SECRET, sandbox: true });
});
afterAll(async () => {
  mock.stop();
  hookServer.stop(true);
  await db.close();
});
beforeEach(async () => {
  await db.reset();
  mock.state.reset();
  await fetch(`${mock.url}/__mock/webhook-url`, {
    method: 'POST',
    body: JSON.stringify({ url: `http://127.0.0.1:${hookServer.port}/` }),
  });
  escrow = new FakeEscrow();
  clock = new Date();
});

const until = async (cond: () => Promise<boolean>, f?: Filler) => {
  for (let i = 0; i < 300; i++) {
    if (f) await f.tick();
    if (await cond()) return;
    await Bun.sleep(20);
  }
  throw new Error('condition not reached');
};

async function issuedCard(account: Address) {
  const card = await issueCardFor(
    { db: db.db, izipay, payer: sandboxPayer(izipay) },
    { account, email: 'c@relay.zelto.test' },
  );
  await until(
    async () => (await db.db.select().from(cards).where(eq(cards.id, card.cardId)))[0]?.status === 'issued',
  );
  return card;
}

let nextId = 1n;
/** An open order as the indexer would write it: amount, cost (3.1% + $1.77) and fee (1.5%). */
async function openOrder(cardRef: Hex, account: Address, usd: number, deadlineInMs = 15 * 60_000) {
  const amountCents = BigInt(Math.round(usd * 100));
  const cost = (amountCents * 310n + 9_999n) / 10_000n + 177n;
  const fee = (amountCents * 150n + 9_999n) / 10_000n;
  const [acct] = await db.db
    .insert(accounts)
    .values({ address: account })
    .onConflictDoUpdate({ target: accounts.address, set: { address: account } })
    .returning();
  const id = nextId++;
  await db.db.insert(reloadOrders).values({
    id,
    accountId: acct?.id as string,
    cardRef,
    amount: centsToDecimal(amountCents),
    cost: centsToDecimal(cost),
    fee: centsToDecimal(fee),
    status: 'open',
    openedTx: keccak256(toHex(`open-${id}`)),
    openedBlock: 1n,
    deadline: new Date(clock.getTime() + deadlineInMs),
    createdAt: clock,
  });
  return id;
}

const topup = async (id: bigint) =>
  (await db.db.select().from(cardTopups).where(eq(cardTopups.orderId, id)))[0];
const topupPosts = () =>
  mock.state.requests.filter((r) => r.method === 'POST' && r.path.endsWith('/topup')).length;

describe('filler', () => {
  test('open reload -> top-up -> pay -> credit -> fill, landing exactly the amount on the card', async () => {
    const card = await issuedCard(ALICE);
    const id = await openOrder(card.cardRef, ALICE, 20);
    const f = filler();
    await until(async () => (await topup(id))?.status === 'filled', f);

    const t = await topup(id);
    expect(t?.creditCents).toBe(2_000n);
    expect(t?.invoiceCents).toBe(invoiceCentsFor(2_000n));
    expect(escrow.fills).toEqual([{ id, ref: keccak256(toHex(t?.providerTxId as string)) }]);
    const balance = decimalToCents((await izipay.getCard(card.providerCardId)).balanceUsd);
    expect(balance).toBeGreaterThanOrEqual(2_000n);
    expect(balance).toBeLessThanOrEqual(2_001n);
    expect(topupPosts()).toBe(1);
  });

  test('one top-up in flight per card: the second order waits for the first', async () => {
    const card = await issuedCard(ALICE);
    const a = await openOrder(card.cardRef, ALICE, 10);
    const b = await openOrder(card.cardRef, ALICE, 15);
    const f = filler();
    await f.tick(); // a requests its top-up, b must wait
    expect((await topup(a))?.status).toBe('invoiced');
    expect((await topup(b))?.status).toBe('claimed');
    await until(async () => (await topup(b))?.status === 'filled', f);
    expect(escrow.fills.map((x) => x.id)).toEqual([a, b]);
    const txs = [(await topup(a))?.providerTxId, (await topup(b))?.providerTxId];
    expect(new Set(txs).size).toBe(2); // each order got its own card transaction
  });

  test('supplier outcome unknown (HTTP 500): never retried, flagged for review, refunded at the deadline', async () => {
    const card = await issuedCard(ALICE);
    const id = await openOrder(card.cardRef, ALICE, 20);
    await fetch(`${mock.url}/__mock/faults`, { method: 'POST', body: JSON.stringify({ faults: ['500'] }) });
    const f = filler();
    await f.tick();
    await f.tick();
    await f.tick();
    expect((await topup(id))?.status).toBe('review');
    expect(topupPosts()).toBe(1); // izipay top-ups are not idempotent: exactly one attempt
    expect(escrow.fills).toEqual([]);

    clock = new Date(clock.getTime() + 16 * 60_000); // past the deadline
    await f.tick();
    expect(escrow.refunds).toEqual([id]);
    expect((await topup(id))?.status).toBe('review');
  });

  test('supplier refuses (card not ready at izipay): failed, refunded at the deadline', async () => {
    const issued = await izipay.issueCard({ clientCardRef: 'not-paid', email: 'x@relay.zelto.test' }); // never paid
    const [acct] = await db.db.insert(accounts).values({ address: BOB }).returning();
    const cardRef = keccak256(toHex('bob-card'));
    await db.db.insert(cards).values({
      accountId: acct?.id as string,
      provider: 'izipay',
      providerCardId: issued.cardId,
      cardRef,
      salt: keccak256(toHex('s')),
      status: 'issued', // our record is wrong: izipay will refuse
    });
    const id = await openOrder(cardRef, BOB, 20);
    const f = filler();
    await f.tick();
    expect((await topup(id))?.status).toBe('failed');
    expect((await topup(id))?.note).toContain('rejected');
    clock = new Date(clock.getTime() + 16 * 60_000);
    await f.tick();
    expect(escrow.refunds).toEqual([id]);
  });

  test('orders that must not start are skipped and refund at the deadline', async () => {
    const card = await issuedCard(ALICE);
    const late = await openOrder(card.cardRef, ALICE, 20, 2 * 60_000); // less than the 5 min margin
    const unknown = await openOrder(keccak256(toHex('nobody')), BOB, 20);
    const f = filler();
    await f.tick();
    expect((await topup(late))?.note).toBe('too close to deadline');
    expect((await topup(unknown))?.note).toBe('unknown card');
    expect(topupPosts()).toBe(0);
  });

  test('a frozen account is never topped up (Zelto-side freeze): skipped, refunds at the deadline', async () => {
    const card = await issuedCard(ALICE);
    const id = await openOrder(card.cardRef, ALICE, 20);
    await db.db.update(accounts).set({ frozen: true }).where(eq(accounts.address, ALICE));
    await filler().tick();
    expect((await topup(id))?.note).toBe('account frozen');
    expect(topupPosts()).toBe(0);
  });

  test('an order whose cost does not cover the supplier is skipped', async () => {
    const card = await issuedCard(ALICE);
    const id = await openOrder(card.cardRef, ALICE, 20);
    await db.db.update(reloadOrders).set({ cost: '0.50' }).where(eq(reloadOrders.id, id));
    await filler().tick();
    expect((await topup(id))?.note).toBe('order cost does not cover supplier');
  });

  test('paid but the card is not credited before the deadline: refunded and flagged for review', async () => {
    const card = await issuedCard(ALICE);
    const id = await openOrder(card.cardRef, ALICE, 20);
    // webhooks stop arriving (e.g. an outage at izipay)
    await fetch(`${mock.url}/__mock/webhook-url`, {
      method: 'POST',
      body: JSON.stringify({ url: 'http://127.0.0.1:9/' }),
    });
    const f = filler();
    await until(async () => (await topup(id))?.status === 'paid', f);
    clock = new Date(clock.getTime() + 16 * 60_000);
    await f.tick();
    expect(escrow.refunds).toEqual([id]);
    expect((await topup(id))?.status).toBe('review');
    expect(escrow.fills).toEqual([]);
    expect((await f.review()).map((r) => r.orderId)).toEqual([id]);
  });

  test('only one filler acts at a time', async () => {
    const card = await issuedCard(ALICE);
    await openOrder(card.cardRef, ALICE, 20);
    const [r1, r2] = await Promise.all([filler().tick(), filler().tick()]);
    expect([r1.locked, r2.locked].sort()).toEqual([false, true]);
    expect(topupPosts()).toBe(1);
  });
});

describe('webhook ingestion', () => {
  test('rejects bad signatures, keeps identifiers only, deduplicates', async () => {
    const body = JSON.stringify({
      id: 'evt_1',
      type: 'topup.completed',
      created: 1,
      data: { card_id: 'c1', transaction_id: 't1', otp: '123456' },
    });
    expect(await ingestIzipayWebhook(db.db, HOOK, body, 'f'.repeat(64))).toEqual({
      ok: false,
      reason: 'invalid signature',
    });
    const sig = new Bun.CryptoHasher('sha256', HOOK).update(body).digest('hex');
    expect(await ingestIzipayWebhook(db.db, HOOK, body, sig)).toEqual({
      ok: true,
      duplicate: false,
      type: 'topup.completed',
    });
    expect(await ingestIzipayWebhook(db.db, HOOK, body, sig)).toEqual({
      ok: true,
      duplicate: true,
      type: 'topup.completed',
    });
    const rows = await db.db.select().from(providerEvents);
    expect(rows.length).toBe(1);
    expect(rows[0]?.transactionId).toBe('t1');
    expect(
      Object.values(rows[0] ?? {})
        .map(String)
        .join(' '),
    ).not.toContain('123456'); // no OTP stored
  });
});

describe('risk hook (M9a)', () => {
  const risky = () => filler({ risk: fillerRiskCheck({ db: db.db, screener: listScreener(db.db) }) });

  test('a held account is skipped before any supplier call and refunds at the deadline', async () => {
    const card = await issuedCard(ALICE);
    const id = await openOrder(card.cardRef, ALICE, 50);
    const [acct] = await db.db.select().from(accounts).where(eq(accounts.address, ALICE));
    const accountId = acct?.id as string;
    await setHold(db.db, {
      accountId,
      reason: 'test',
      eventId: await logEvent(db.db, {
        accountId,
        kind: 'hold_set',
        action: 'hold',
        detail: { note: 'test' },
      }),
    });
    const f = risky();
    await f.tick();
    expect(await topup(id)).toMatchObject({ status: 'skipped', note: 'risk: account on hold' });
    expect(topupPosts()).toBe(0);
    clock = new Date(clock.getTime() + 16 * 60_000);
    await f.tick();
    expect(escrow.refunds).toEqual([id]);
  });

  test('an order whose account address is listed is skipped and the account is held', async () => {
    const card = await issuedCard(BOB);
    await db.db
      .insert(screenList)
      .values({ address: BOB.toLowerCase(), source: 'ofac', label: 'test listing' });
    const id = await openOrder(card.cardRef, BOB, 50);
    await risky().tick();
    expect(await topup(id)).toMatchObject({ status: 'skipped', note: 'risk: account address listed' });
    expect(await db.db.select().from(riskHolds)).toHaveLength(1);
    expect(topupPosts()).toBe(0);
  });

  test('over the new-account cap is skipped (escrow backstop); within it the reload is filled', async () => {
    const a = await issuedCard(ALICE);
    const over = await openOrder(a.cardRef, ALICE, 300);
    const f = risky();
    await f.tick();
    expect(await topup(over)).toMatchObject({
      status: 'skipped',
      note: 'risk: over the new-account daily cap',
    });
    const b = await issuedCard(BOB);
    const ok = await openOrder(b.cardRef, BOB, 200);
    await until(async () => (await topup(ok))?.status === 'filled', f);
  });
});

test('a fill that landed before a crash is recorded, not sent again', async () => {
  const card = await issuedCard(ALICE);
  const id = await openOrder(card.cardRef, ALICE, 50);
  // the previous filler sent fill() and died before recording it; the indexer has since seen ReloadFilled
  await db.db
    .insert(cardTopups)
    .values({ orderId: id, status: 'completed', cardId: card.cardId, providerTxId: 'tx_landed' });
  await db.db.update(reloadOrders).set({ status: 'filled' }).where(eq(reloadOrders.id, id));
  await filler().tick();
  expect(await topup(id)).toMatchObject({ status: 'filled', note: 'fill seen on chain' });
  expect(escrow.fills).toEqual([]);
});
