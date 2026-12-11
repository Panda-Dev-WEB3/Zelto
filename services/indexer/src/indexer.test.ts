import { afterAll, beforeAll, beforeEach, describe, expect, setSystemTime, test } from 'bun:test';
import { ZELTO_EVENTS, type ZeltoContract, type ZeltoDeployment } from '@zelto/chain';
import {
  accounts,
  cashbackClaims,
  cashbackEpochs,
  chainLogs,
  deposits,
  fees,
  reloadOrders,
  stakes,
} from '@zelto/db';
import { testDb } from '@zelto/db/testing';
import { asc, desc, eq } from 'drizzle-orm';
import {
  type Abi,
  type AbiEvent,
  type Address,
  encodeAbiParameters,
  encodeEventTopics,
  type Hex,
  keccak256,
  parseAbi,
  parseUnits,
  toHex,
} from 'viem';
import { Indexer, MAX_RANGE } from './indexer';
import type { LogSource, RawLog } from './source';

const addr = (n: number) => `0x${n.toString(16).padStart(40, '0')}` as Address;
const DEPLOYMENT: ZeltoDeployment = {
  chainId: 31337,
  startBlock: 100,
  operator: addr(0xaa),
  usdc: addr(0xa1),
  zelt: addr(0xa2),
  reloadEscrow: addr(0xe1),
  feeSplitter: addr(0xe2),
  cashbackDistributor: addr(0xe3),
  zeltStaking: addr(0xe4),
  burnRouter: addr(0xe5),
  numberRegistry: addr(0xe6),
};
const ALICE = '0x00000000000000000000000000000000000A11cE' as Address;
const BOB = '0x0000000000000000000000000000000000000B0b' as Address;

/** Builds a raw log for one of our contracts' events. */
function makeLog(
  contract: ZeltoContract,
  eventName: string,
  args: Record<string, unknown>,
): Omit<RawLog, 'blockNumber' | 'blockHash' | 'transactionHash' | 'logIndex'> {
  const abi = ZELTO_EVENTS[contract] as Abi;
  const ev = abi.find((x) => x.type === 'event' && x.name === eventName) as AbiEvent;
  const topics = encodeEventTopics({ abi: [ev], eventName, args: args as never }) as [Hex, ...Hex[]];
  const nonIndexed = ev.inputs.filter((i) => !i.indexed);
  const data = encodeAbiParameters(nonIndexed, nonIndexed.map((i) => args[i.name as string]) as never);
  return { address: DEPLOYMENT[contract], topics, data };
}

/** In-memory chain: blocks with hashes and logs, reorgable. */
class FakeChain implements LogSource {
  blocks = new Map<bigint, { hash: Hex; time: Date; logs: RawLog[] }>();
  headNumber = 99n;
  finalizedNumber = 0n;
  private salt = 0;

  mine(...logs: ReturnType<typeof makeLog>[]): bigint {
    const n = ++this.headNumber;
    const hash = keccak256(toHex(`block-${n}-${this.salt}`));
    this.blocks.set(n, {
      hash,
      time: new Date(Date.UTC(2026, 11, 4) + Number(n) * 1000),
      logs: logs.map((l, i) => ({
        ...l,
        blockNumber: n,
        blockHash: hash,
        transactionHash: keccak256(toHex(`tx-${n}-${i}-${this.salt}`)),
        logIndex: i,
      })),
    });
    return n;
  }

  /** Drops blocks >= n (a reorg); the next mine() calls rebuild them with new hashes. */
  reorgFrom(n: bigint) {
    for (const k of [...this.blocks.keys()]) if (k >= n) this.blocks.delete(k);
    this.headNumber = n - 1n;
    this.salt++;
  }

  /** Whether logs carry `blockTime` (like RPCs that return `blockTimestamp`); otherwise blockTime() is used. */
  withTimestamps = true;
  blockTimeCalls = 0;

  finalized = async () => this.finalizedNumber;
  blockTime = async (n: bigint) => {
    this.blockTimeCalls++;
    return this.blocks.get(n)?.time ?? new Date(0);
  };
  poll = async (_a: Address[], from: bigint, to?: bigint) => {
    const out: RawLog[] = [];
    for (let n = from; n <= (to ?? this.headNumber); n++) {
      const b = this.blocks.get(n);
      for (const l of b?.logs ?? []) out.push(this.withTimestamps ? { ...l, blockTime: b?.time } : l);
    }
    return { head: this.headNumber, logs: out };
  };
}

const opened = (id: bigint, account: Address, amount: string, cost = 0n) =>
  makeLog('reloadEscrow', 'ReloadOpened', {
    id,
    account,
    cardRef: keccak256(toHex(`card-${account}`)),
    amount: parseUnits(amount, 6),
    cost,
    fee: (parseUnits(amount, 6) * 150n + 9_999n) / 10_000n,
    deadline: 1_796_400_000n,
  });

const USDC_TEST_EVENTS = parseAbi([
  'event Transfer(address indexed from, address indexed to, uint256 value)',
  'event Approval(address indexed owner, address indexed spender, uint256 value)',
]);
/** A raw log from the deployment's USDC (not a Zelto contract, so not in ZELTO_EVENTS). */
function usdcLog(
  eventName: 'Transfer' | 'Approval',
  args: Record<string, unknown>,
): ReturnType<typeof makeLog> {
  const ev = USDC_TEST_EVENTS.find((x) => x.name === eventName) as AbiEvent;
  const topics = encodeEventTopics({ abi: [ev], eventName, args: args as never }) as [Hex, ...Hex[]];
  const nonIndexed = ev.inputs.filter((i) => !i.indexed);
  const data = encodeAbiParameters(nonIndexed, nonIndexed.map((i) => args[i.name as string]) as never);
  return { address: DEPLOYMENT.usdc, topics, data };
}

let db: Awaited<ReturnType<typeof testDb>>;
let chain: FakeChain;
let indexer: Indexer;

beforeAll(async () => {
  db = await testDb();
});
afterAll(async () => {
  await db.close();
});
beforeEach(async () => {
  await db.reset();
  chain = new FakeChain();
  indexer = new Indexer(db.db, chain, DEPLOYMENT);
  await indexer.poll(); // a running indexer already knows the head (it reads one block to learn it)
});

const snapshot = async () => ({
  logs: (
    await db.db.select().from(chainLogs).orderBy(asc(chainLogs.blockNumber), asc(chainLogs.logIndex))
  ).map((l) => `${l.blockNumber}:${l.logIndex}:${l.event}:${l.blockHash}`),
  orders: (await db.db.select().from(reloadOrders).orderBy(asc(reloadOrders.id))).map(
    (o) => `${o.id}:${o.status}:${o.amount}:${o.fee}`,
  ),
  fees: (await db.db.select().from(fees)).map((f) => `${f.orderId}:${f.amount}`),
  epochs: (await db.db.select().from(cashbackEpochs)).map(
    (e) => `${e.epoch}:${e.status}:${e.total}:${e.claimed}`,
  ),
  claims: (await db.db.select().from(cashbackClaims)).map((c) => `${c.epoch}:${c.account}:${c.amount}`),
  stakes: (await db.db.select().from(stakes)).map((s) => `${s.account}:${s.amount}`),
  numbers: (await db.db.select().from(accounts)).map((a) => `${a.address}:${a.number}`).sort(),
});

describe('indexer', () => {
  test('USDC transfers to Zelto accounts become deposits; other transfers and Approvals do not', async () => {
    await db.db.insert(accounts).values({ address: ALICE });
    chain.mine(
      usdcLog('Transfer', { from: BOB, to: ALICE, value: parseUnits('5', 6) }),
      usdcLog('Transfer', { from: ALICE, to: addr(0x99), value: parseUnits('1', 6) }),
      usdcLog('Approval', { owner: ALICE, spender: DEPLOYMENT.reloadEscrow, value: parseUnits('100', 6) }),
    );
    const r = await indexer.poll();
    expect(r?.inserted).toBe(2); // the two transfers; the Approval is not stored
    expect(await db.db.select().from(deposits)).toEqual([
      expect.objectContaining({
        fromAddr: BOB.toLowerCase(),
        amount: '5.000000',
        logIndex: 0,
        screenedAt: null,
      }),
    ]);
    chain.mine();
    const again = await indexer.poll(); // the re-read window includes the Approval again: no false reorg
    expect(again?.reorgFrom).toBeUndefined();
    expect(await db.db.select().from(chainLogs)).toHaveLength(2);
  });

  test('a zero-value Transfer (anyone can emit one via transferFrom) never becomes a deposit; 1 unit does', async () => {
    await db.db.insert(accounts).values({ address: ALICE });
    chain.mine(usdcLog('Transfer', { from: BOB, to: ALICE, value: 0n }));
    await indexer.poll();
    expect(await db.db.select().from(deposits)).toEqual([]);
    chain.mine(usdcLog('Transfer', { from: BOB, to: ALICE, value: 1n }));
    await indexer.poll();
    expect(await db.db.select().from(deposits)).toEqual([expect.objectContaining({ amount: '0.000001' })]);
  });

  test('a reorg rebuilds deposits from the kept logs', async () => {
    await db.db.insert(accounts).values({ address: ALICE });
    chain.mine(usdcLog('Transfer', { from: BOB, to: ALICE, value: parseUnits('5', 6) }));
    const n = chain.mine(usdcLog('Transfer', { from: BOB, to: ALICE, value: parseUnits('7', 6) }));
    await indexer.poll();
    expect(await db.db.select().from(deposits)).toHaveLength(2);
    chain.reorgFrom(n);
    chain.mine();
    const r = await indexer.poll();
    expect(r?.reorgFrom).toBe(n);
    expect((await db.db.select().from(deposits)).map((d) => d.amount)).toEqual(['5.000000']);
  });

  test('reload opened then filled lands in reload_orders and fees', async () => {
    chain.mine(opened(1n, ALICE, '100', 4_870_000n));
    const r1 = await indexer.poll();
    expect(r1?.inserted).toBe(1);
    let [o] = await db.db.select().from(reloadOrders);
    expect(o?.status).toBe('open');
    expect(o?.amount).toBe('100.000000');
    expect(o?.fee).toBe('1.500000');
    expect(o?.cost).toBe('4.870000');

    chain.mine(makeLog('reloadEscrow', 'ReloadFilled', { id: 1n, providerRefHash: keccak256(toHex('ref')) }));
    await indexer.poll();
    [o] = await db.db.select().from(reloadOrders);
    expect(o?.status).toBe('filled');
    const f = await db.db.select().from(fees);
    expect(f).toEqual([expect.objectContaining({ orderId: 1n, amount: '1.500000' })]);
  });

  test('refund, numbers, cashback epochs/claims and stakes', async () => {
    chain.mine(
      opened(1n, ALICE, '50'),
      makeLog('numberRegistry', 'Registered', { account: ALICE, number: 12_345_674 }),
      makeLog('cashbackDistributor', 'EpochPosted', {
        epoch: 7n,
        root: keccak256(toHex('root')),
        total: parseUnits('10', 6),
        claimableAt: 1_796_400_000n,
      }),
    );
    chain.mine(
      makeLog('reloadEscrow', 'ReloadRefunded', { id: 1n }),
      makeLog('cashbackDistributor', 'Claimed', { epoch: 7n, account: BOB, amount: parseUnits('4', 6) }),
      makeLog('zeltStaking', 'Staked', {
        account: ALICE,
        added: parseUnits('1000', 18),
        amount: parseUnits('1000', 18),
        lockedUntil: 1_800_000_000n,
      }),
      makeLog('zeltStaking', 'Withdrawn', { account: ALICE, amount: parseUnits('250', 18) }),
    );
    await indexer.poll();
    const s = await snapshot();
    expect(s.orders).toEqual(['1:refunded:50.000000:0.750000']);
    expect(s.numbers).toContain(`${ALICE}:12345674`);
    expect(s.epochs).toEqual(['7:posted:10.000000:4.000000']);
    expect(s.claims).toEqual([`7:${BOB}:4.000000`]);
    expect(s.stakes).toEqual([`${ALICE}:750.000000000000000000`]);
  });

  test('re-polling the same blocks is idempotent', async () => {
    chain.mine(opened(1n, ALICE, '10'));
    chain.mine(opened(2n, BOB, '20'));
    await indexer.poll();
    const before = await snapshot();
    await indexer.poll();
    await indexer.poll();
    expect(await snapshot()).toEqual(before);
  });

  test('a reorg removes orphaned logs and rebuilds projections from the new chain', async () => {
    chain.mine(opened(1n, ALICE, '10'));
    const b2 = chain.mine(opened(2n, BOB, '20'));
    chain.mine(makeLog('reloadEscrow', 'ReloadFilled', { id: 2n, providerRefHash: keccak256(toHex('r')) }));
    await indexer.poll();
    expect((await snapshot()).orders).toEqual(['1:open:10.000000:0.150000', '2:filled:20.000000:0.300000']);

    // blocks from b2 on are replaced: order 2 is now 30 USDC and never filled; order 1 is filled instead
    chain.reorgFrom(b2);
    chain.mine(opened(2n, BOB, '30'));
    chain.mine(makeLog('reloadEscrow', 'ReloadFilled', { id: 1n, providerRefHash: keccak256(toHex('r1')) }));
    const r = await indexer.poll();
    expect(r?.reorgFrom).toBe(b2);

    const after = await snapshot();
    expect(after.orders).toEqual(['1:filled:10.000000:0.150000', '2:open:30.000000:0.450000']);
    expect(after.fees).toEqual(['1:0.150000']);
    expect(
      after.logs.every((l) => !l.includes(`${b2}:`) || l.endsWith(chain.blocks.get(b2)?.hash ?? '')),
    ).toBe(true);

    // the result equals indexing the final chain from scratch
    await db.reset();
    const fresh = new Indexer(db.db, chain, DEPLOYMENT);
    while ((await fresh.poll())?.to !== chain.headNumber) {}
    const rebuilt = await snapshot();
    expect(rebuilt.orders).toEqual(after.orders);
    expect(rebuilt.fees).toEqual(after.fees);
    expect(rebuilt.logs).toEqual(after.logs);
  });

  test('a reorg that only drops logs is detected', async () => {
    chain.mine(opened(1n, ALICE, '10'));
    const b2 = chain.mine(opened(2n, BOB, '20'));
    await indexer.poll();
    chain.reorgFrom(b2);
    chain.mine(); // empty replacement block
    const r = await indexer.poll();
    expect(r?.reorgFrom).toBe(b2);
    expect((await snapshot()).orders).toEqual(['1:open:10.000000:0.150000']);
  });

  test('finalized blocks are marked and not re-read', async () => {
    chain.mine(opened(1n, ALICE, '10'));
    chain.mine(opened(2n, BOB, '20'));
    chain.finalizedNumber = 100n;
    await indexer.poll(); // within the 5 s refresh window: the finalized tag is not re-read yet
    expect((await db.db.select().from(chainLogs)).every((r) => !r.finalized)).toBe(true);
    setSystemTime(new Date(Date.now() + 6_000));
    try {
      await indexer.poll();
    } finally {
      setSystemTime();
    }
    const rows = await db.db.select().from(chainLogs).orderBy(asc(chainLogs.blockNumber));
    expect(rows.map((r) => r.finalized)).toEqual([true, false]);
  });

  test('logs from other contracts or unknown events are ignored', async () => {
    chain.mine({ ...opened(1n, ALICE, '10'), address: addr(0xdead) });
    const r = await indexer.poll();
    expect(r?.inserted).toBe(0);
  });

  test('nothing to do before the start block or when caught up', async () => {
    expect(await indexer.poll()).toBeNull(); // head 99 < start 100
    chain.mine();
    expect(await indexer.poll()).toEqual({ from: 100n, to: 100n, inserted: 0 });
  });
});

describe('indexer RPC use', () => {
  test('block times come from the logs when the RPC provides them, else one lookup per block', async () => {
    chain.mine(opened(1n, ALICE, '10'), opened(2n, BOB, '20'));
    await indexer.poll();
    expect(chain.blockTimeCalls).toBe(0);
    chain.withTimestamps = false;
    chain.mine(opened(3n, ALICE, '30'), opened(4n, BOB, '40'));
    await indexer.poll();
    expect(chain.blockTimeCalls).toBe(1);
    const [row] = await db.db
      .select()
      .from(chainLogs)
      .where(eq(chainLogs.logIndex, 1))
      .orderBy(desc(chainLogs.blockNumber));
    expect(row?.blockTime).toEqual(chain.blocks.get(row?.blockNumber ?? 0n)?.time);
  });

  test('a (re)started indexer learns the head with one block, catches up in bounded ranges, then follows', async () => {
    chain.mine(opened(1n, ALICE, '10'));
    for (let i = 0; i < 2_500; i++) chain.mine();
    chain.mine(opened(2n, BOB, '20'));

    const restarted = new Indexer(db.db, chain, DEPLOYMENT);
    const r1 = await restarted.poll(); // head unknown: one block
    expect(r1?.to).toBe(r1?.from);
    const r2 = await restarted.poll(); // far behind: bounded
    expect(r2 && r2.to - r2.from + 1n).toBe(MAX_RANGE);
    let r = r2;
    while (r && r.to < chain.headNumber) r = await restarted.poll();
    expect(r?.to).toBe(chain.headNumber);
    expect((await snapshot()).orders.length).toBe(2);
  });

  test('an RPC error makes the next poll start small again', async () => {
    chain.mine(opened(1n, ALICE, '10'));
    await indexer.poll();
    await indexer.poll();
    const original = chain.poll;
    chain.poll = async () => {
      throw new Error('range too large');
    };
    expect(indexer.poll()).rejects.toThrow('range too large');
    chain.poll = original;
    const r = await indexer.poll();
    expect(r?.to).toBe(r?.from); // one-block probe after the error
  });
});

describe('indexer run loop', () => {
  test('run() indexes without an onPoll callback, and stop() waits for the loop', async () => {
    chain.mine(opened(1n, ALICE, '10'));
    const stop = indexer.run(10);
    for (let i = 0; i < 200 && (await snapshot()).orders.length === 0; i++) await Bun.sleep(10);
    await stop();
    expect((await snapshot()).orders).toEqual(['1:open:10.000000:0.150000']);
    expect(indexer.polls).toBeGreaterThan(0);
  });

  test('run() reports errors and keeps polling', async () => {
    const errors: unknown[] = [];
    const original = chain.poll;
    let fail = 2;
    chain.poll = async (...a) => {
      if (fail-- > 0) throw new Error('rpc down');
      return original(...a);
    };
    chain.mine(opened(1n, ALICE, '10'));
    const stop = indexer.run(10, undefined, (e) => errors.push(e));
    for (let i = 0; i < 200 && (await snapshot()).orders.length === 0; i++) await Bun.sleep(10);
    await stop();
    expect(errors.length).toBe(2);
    expect((await snapshot()).orders.length).toBe(1);
  });

  test('a stalled poll is reported with its stage', async () => {
    const errors: string[] = [];
    chain.poll = () => new Promise(() => {}); // never answers
    const stop = indexer.run(10, undefined, (e) => errors.push(String(e)), 50);
    for (let i = 0; i < 300 && errors.length === 0; i++) await Bun.sleep(10);
    void stop(); // the hung poll never finishes; do not await it
    expect(errors[0]).toContain('stalled');
    expect(errors[0]).toContain('stage rpc');
  });
});
