/**
 * Chaos test (backend spec §9, M9a). 100 reloads in sequence; each draws, from a seeded random source:
 * - one supplier fault: 500, 429, timeout, partial, no-invoice, dup-webhook (izipay mock), the supplier killed
 *   during the top-up request (restarted with its saved state), webhooks lost (dead webhook URL), or none;
 * - a filler crash point: requesting, invoiced, paying, paid, completed, or none. The instance is dropped (its
 *   database connection cut) and a new one continues from the database.
 * Then the clock passes the deadline and ticks settle. Every order must be filled or refunded (never open), with at
 * most one top-up POST, a final top-up step, and a card credited for a refunded order always in review.
 * A failure prints the seed and the order's step history.
 *   CHAOS_SEED=<n> bun test services/filler/src/chaos.test.ts    re-run one seed
 *   CHAOS_RUNS=<n>                                                fewer or more runs (default 100)
 * The seed fixes every run's fault, crash point and amount, except run 0, which is forced (fault none, kill
 * completed) whatever the seed; socket timing (timeouts, the supplier restart) is real,
 * and the invariants must hold whichever way it falls.
 */
import { afterAll, beforeAll, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { centsToDecimal, decimalToCents, type Invoice, IzipayClient, type IzipayConfig } from '@zelto/cards';
import { accounts, cards, cardTopups, connect, reloadOrders } from '@zelto/db';
import { TEST_DATABASE_URL, testDb } from '@zelto/db/testing';
import { createMock } from '@zelto/izipay-mock';
import { eq } from 'drizzle-orm';
import { type Address, getAddress, type Hex, keccak256, toHex } from 'viem';
import { Filler } from './filler';
import { issueCardFor } from './issue';
import { type EscrowWriter, type InvoicePayer, sandboxPayer } from './ports';
import { ingestIzipayWebhook } from './webhook';

const KEY = 'izpk_test_chaos';
const SECRET = 'izps_test_chaos_secret';
const HOOK = 'whsec_test_chaos';
const RUNS = Number(process.env.CHAOS_RUNS ?? 100);
const SEED = Number(process.env.CHAOS_SEED ?? Math.floor(Math.random() * 2 ** 31));
const DEAD_HOOK = 'http://127.0.0.1:9/';

type MockFault = '500' | '429' | 'timeout' | 'partial' | 'no-invoice' | 'dup-webhook';
type Fault = MockFault | 'none' | 'supplier-killed' | 'webhooks-lost';
type Kill = 'requesting' | 'invoiced' | 'paying' | 'paid' | 'completed';
const MOCK_FAULTS: readonly MockFault[] = ['500', '429', 'timeout', 'partial', 'no-invoice', 'dup-webhook'];
const FAULTS: readonly Fault[] = ['none', ...MOCK_FAULTS, 'supplier-killed', 'webhooks-lost'];
const KILLS: readonly (Kill | null)[] = [null, 'requesting', 'invoiced', 'paying', 'paid', 'completed'];
const FINAL = ['filled', 'failed', 'review', 'skipped'];
type Run = { i: number; fault: Fault; kill: Kill | null; usd: number };
type Mock = ReturnType<typeof createMock>;

/** mulberry32: small and seedable. */
function rng(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
  };
}
const pick = <T>(r: () => number, xs: readonly T[]) => xs[Math.floor(r() * xs.length)] as T;
const msg = (e: unknown) => (e instanceof Error ? e.message : String(e));

let db: Awaited<ReturnType<typeof testDb>>;
let hookServer: ReturnType<typeof Bun.serve>;
let clock = new Date();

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
});
afterAll(async () => {
  hookServer.stop(true);
  await db.close();
});

/** The escrow as the chain enforces it: fill only an open order before its deadline; refund only after it. */
const strict: EscrowWriter = {
  async fill(id) {
    const [o] = await db.db.select().from(reloadOrders).where(eq(reloadOrders.id, id));
    if (o?.status !== 'open') throw new Error(`NotOpen(${id})`);
    if (clock.getTime() >= o.deadline.getTime()) throw new Error(`DeadlinePassed(${id})`);
    await db.db.update(reloadOrders).set({ status: 'filled' }).where(eq(reloadOrders.id, id));
    return `0xf111${id.toString(16).padStart(60, '0')}` as Hex;
  },
  async refund(id) {
    const [o] = await db.db.select().from(reloadOrders).where(eq(reloadOrders.id, id));
    if (o?.status !== 'open') throw new Error(`NotOpen(${id})`);
    if (clock.getTime() < o.deadline.getTime()) throw new Error(`DeadlineNotReached(${id})`);
    await db.db.update(reloadOrders).set({ status: 'refunded' }).where(eq(reloadOrders.id, id));
    return `0xdef0${id.toString(16).padStart(60, '0')}` as Hex;
  },
};

/** izipay client whose top-up can be interrupted: `during` runs with the request in flight, `after` once answered. */
class ChaosIzipay extends IzipayClient {
  constructor(
    cfg: IzipayConfig,
    private readonly hooks: { during?: () => void; after?: () => void },
  ) {
    super(cfg);
  }
  override async topup(cardId: string, amountUsd: string) {
    const pending = super.topup(cardId, amountUsd);
    this.hooks.during?.();
    const r = await pending;
    this.hooks.after?.();
    return r;
  }
}

const post = async (m: Mock, path: string, body: unknown) => {
  const r = await fetch(`${m.url}${path}`, { method: 'POST', body: JSON.stringify(body) });
  if (!r.ok) throw new Error(`mock ${path}: HTTP ${r.status}`);
};

async function waitFor(what: string, cond: () => Promise<boolean>) {
  for (let i = 0; i < 300; i++) {
    if (await cond()) return;
    await Bun.sleep(10);
  }
  throw new Error(`timed out waiting for ${what}`);
}

type Outcome = { label: string; seenOnChain: boolean; creditedRefund: boolean };

async function runOne(run: Run, dir: string): Promise<Outcome> {
  const history: string[] = [];
  const logs: string[] = [];
  const mocks: Mock[] = [];
  const conns: ReturnType<typeof connect>[] = [];
  const statePath = join(dir, `izipay-${run.i}.json`);
  const startMock = (port = 0) => {
    const m = createMock({
      port,
      apiKey: KEY,
      apiSecret: SECRET,
      webhookUrl: `http://127.0.0.1:${hookServer.port}/`,
      webhookSecret: HOOK,
      stepDelayMs: 5,
      timeoutMs: 500,
      statePath,
    });
    mocks.push(m);
    return m;
  };
  let mock = startMock();
  const port = mock.server.port as number;
  const cfg: IzipayConfig = {
    baseUrl: `${mock.url}/api/v1`,
    apiKey: KEY,
    apiSecret: SECRET,
    sandbox: true,
    timeoutMs: 250,
  };
  const plain = new IzipayClient(cfg);
  let restarted = false;

  /** One filler "process": its own connection pool; `die()` cuts it without waiting (a crash). */
  const instance = (killAt: Kill | null) => {
    const conn = connect(TEST_DATABASE_URL);
    conns.push(conn);
    const self = { dead: false, filler: undefined as unknown as Filler };
    const die = (where: string) => {
      if (self.dead) return;
      self.dead = true;
      logs.push(`filler killed ${where}`);
      void conn.sql.end({ timeout: 0 });
      throw new Error(`filler killed ${where}`);
    };
    const izipay = new ChaosIzipay(cfg, {
      during:
        run.fault === 'supplier-killed' && !restarted
          ? () => {
              restarted = true;
              mock.stop(); // saves its state and closes the in-flight request
              mock = startMock(port);
              logs.push('supplier restarted mid top-up');
            }
          : undefined,
      after:
        killAt === 'requesting' ? () => die('with the top-up request answered but not recorded') : undefined,
    });
    const inner = sandboxPayer(izipay);
    const payer: InvoicePayer = {
      name: 'chaos',
      pay: async (invoice: Invoice) => {
        const r = await inner.pay(invoice);
        if (killAt === 'paying') die('after paying the invoice, before recording it');
        return r;
      },
    };
    const escrow: EscrowWriter = {
      fill: async (id, ref) => {
        const h = await strict.fill(id, ref);
        if (killAt === 'completed') die('after the fill transaction, before recording it');
        return h;
      },
      refund: (id) => strict.refund(id),
    };
    self.filler = new Filler(
      { db: conn.db, izipay, payer, escrow },
      { marginMs: 5 * 60_000, refundGraceMs: 0, now: () => clock, log: (m) => logs.push(m) },
    );
    return Object.assign(self, {
      die: (where: string) => {
        try {
          die(where);
        } catch {}
      },
    });
  };

  try {
    clock = new Date();
    const account = getAddress(keccak256(toHex(`chaos-${SEED}-${run.i}`)).slice(0, 42)) as Address;
    const card = await issueCardFor(
      { db: db.db, izipay: plain, payer: sandboxPayer(plain) },
      { account, email: 'chaos@relay.zelto.test' },
    );
    await waitFor(
      'card issued',
      async () => (await db.db.select().from(cards).where(eq(cards.id, card.cardId)))[0]?.status === 'issued',
    );
    const before = decimalToCents((await plain.getCard(card.providerCardId)).balanceUsd);

    const amountCents = BigInt(run.usd * 100);
    const [acct] = await db.db.select().from(accounts).where(eq(accounts.address, account));
    const id = 1n;
    await db.db.insert(reloadOrders).values({
      id,
      accountId: acct?.id as string,
      cardRef: card.cardRef,
      amount: centsToDecimal(amountCents),
      cost: centsToDecimal((amountCents * 310n + 9_999n) / 10_000n + 177n),
      fee: centsToDecimal((amountCents * 150n + 9_999n) / 10_000n),
      status: 'open',
      openedTx: keccak256(toHex(`chaos-open-${run.i}`)),
      openedBlock: 1n,
      deadline: new Date(clock.getTime() + 15 * 60_000),
      createdAt: clock,
    });

    if ((MOCK_FAULTS as readonly string[]).includes(run.fault))
      await post(mock, '/__mock/faults', { faults: [run.fault] });
    if (run.fault === 'webhooks-lost') await post(mock, '/__mock/webhook-url', { url: DEAD_HOOK });

    const step = async () => (await db.db.select().from(cardTopups).where(eq(cardTopups.orderId, id)))[0];
    let current = instance(run.kill);
    const tick = async () => {
      if (current.dead) current = instance(null); // a new process continues from the database
      try {
        await current.filler.tick();
      } catch (e) {
        logs.push(`tick: ${msg(e)}`);
      }
      const s = (await step())?.status;
      if (s && history.at(-1) !== s) history.push(s);
      if (!current.dead && (run.kill === 'invoiced' || run.kill === 'paid') && s === run.kill)
        current.die(`after reaching ${s}`);
      return s;
    };

    // phase 1: work the order until its step is final or stops moving
    let unchanged = 0;
    let lastSeen: string | undefined;
    for (let n = 0; n < 150 && unchanged < 40; n++) {
      const s = await tick();
      if (s && FINAL.includes(s)) break;
      unchanged = s === lastSeen ? unchanged + 1 : 0;
      lastSeen = s;
      await Bun.sleep(15);
    }
    // phase 2: faults off, the clock past the deadline, ticks until the escrow settles
    await post(mock, '/__mock/faults', { faults: [] });
    clock = new Date(clock.getTime() + 16 * 60_000);
    for (let n = 0; n < 30; n++) {
      const s = await tick();
      const [o] = await db.db.select().from(reloadOrders).where(eq(reloadOrders.id, id));
      if (o?.status !== 'open' && s && FINAL.includes(s)) break;
      await Bun.sleep(15);
    }

    const [o] = await db.db.select().from(reloadOrders).where(eq(reloadOrders.id, id));
    const t = await step();
    const posts = mocks
      .flatMap((m) => m.state.requests)
      .filter((r) => r.method === 'POST' && r.path.endsWith(`/cards/${card.providerCardId}/topup`)).length;
    // read the supplier's ledger directly: a second signed GET within the same second would be rejected as a replay
    const after = BigInt(Math.round((mock.state.cards.get(card.providerCardId)?.balance ?? 0) * 100));
    const credited = after > before;
    const problems: string[] = [];
    if (o?.status !== 'filled' && o?.status !== 'refunded') problems.push(`order is ${o?.status}`);
    if (posts > 1) problems.push(`${posts} top-up POSTs`);
    if (!t || !FINAL.includes(t.status)) problems.push(`top-up step ends at ${t?.status}`);
    if (o?.status === 'refunded' && credited && t?.status !== 'review')
      problems.push('card credited for a refunded order, but not in review');
    if (o?.status === 'filled' && t?.status !== 'filled')
      problems.push(`order filled on chain but the top-up step ends at ${t?.status}`);
    if (o?.status === 'filled' && !credited) problems.push('order filled but the card was not credited');
    if (problems.length)
      throw new Error(
        `chaos seed ${SEED} run ${run.i} (fault ${run.fault}, crash ${run.kill ?? 'none'}, $${run.usd}): ${problems.join('; ')}\n` +
          `  steps: ${history.join(' -> ')}\n  note: ${t?.note ?? ''}\n  log: ${logs.join(' | ')}`,
      );
    if (process.env.CHAOS_VERBOSE)
      console.log(
        `[chaos] run ${run.i} ${run.fault}/${run.kill ?? 'none'}: ${o?.status}/${t?.status} steps ${history.join('>')} note ${t?.note ?? ''}`,
      );
    return {
      label: `${o?.status}/${t?.status}`,
      seenOnChain: t?.note === 'fill seen on chain',
      creditedRefund: o?.status === 'refunded' && credited,
    };
  } finally {
    mock.stop();
    await Promise.allSettled(conns.map((c) => c.sql.end({ timeout: 1 })));
  }
}

test(`chaos: ${RUNS} reloads with seeded supplier faults and filler crashes`, async () => {
  console.log(`[chaos] seed ${SEED} (re-run: CHAOS_SEED=${SEED} bun test services/filler/src/chaos.test.ts)`);
  const random = rng(SEED);
  const dir = mkdtempSync(join(tmpdir(), 'zelto-chaos-'));
  const tally: Record<string, number> = {};
  let seenOnChain = 0;
  let creditedRefunds = 0;
  try {
    for (let i = 0; i < RUNS; i++) {
      const drawn: Run = {
        i,
        fault: pick(random, FAULTS),
        kill: pick(random, KILLS),
        usd: 20 + Math.floor(random() * 181),
      };
      // run 0 is fixed: the fill lands, the filler dies before recording it (the 'fill seen on chain' path)
      const run: Run = i === 0 ? { ...drawn, fault: 'none', kill: 'completed' } : drawn;
      await db.reset();
      const outcome = await runOne(run, dir);
      tally[outcome.label] = (tally[outcome.label] ?? 0) + 1;
      if (outcome.seenOnChain) seenOnChain++;
      if (outcome.creditedRefund) creditedRefunds++;
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
  console.log(`[chaos] ${RUNS} runs: ${JSON.stringify(tally)}`);
  console.log(
    `[chaos] fill seen on chain: ${seenOnChain}; credited-then-refunded (all in review): ${creditedRefunds}`,
  );
  expect(Object.values(tally).reduce((a, b) => a + b, 0)).toBe(RUNS);
  // the test must keep covering its own fix
  expect(tally['filled/filled'] ?? 0).toBeGreaterThan(0);
  expect(seenOnChain).toBeGreaterThan(0);
}, 600_000);
