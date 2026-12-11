/**
 * M5 done-when: "end-to-end reload on the sandbox, refund path proven".
 *
 *   bun run test:local:m5   anvil clone of 46630 + contracts deployed there (time fast-forwarded). CI.
 *   bun run m5:testnet      Robinhood testnet 46630 (contracts in contracts/deployments/46630.json; waits for the
 *                           5-minute testnet deadline). Needs ZELTO_TESTNET_RELAYER_KEY.
 * Both need Postgres (docker compose up -d db) and use the zelto_test database.
 *
 * Runs the real pieces together: chain, indexer, API webhook endpoint, izipay sandbox (ported mock), filler.
 *   A. a $20 reload is filled: the card gets exactly $20, settlement gets amount + supplier cost, the splitter the fee
 *   B. a reload whose supplier call fails (HTTP 500, outcome unknown) is never retried, and is refunded in full at
 *      the deadline by the filler's refund keeper
 */
import { join } from 'node:path';
import { createApp } from '@zelto/api';
import { centsToDecimal, decimalToCents, IzipayClient } from '@zelto/cards';
import { deploymentFor, type ZeltoDeployment } from '@zelto/chain';
import { cards, cardTopups, chainLogs, reloadOrders } from '@zelto/db';
import { testDb } from '@zelto/db/testing';
import { Filler, issueCardFor, sandboxPayer, viemEscrow } from '@zelto/filler';
import { Indexer, viemSource } from '@zelto/indexer';
import { createMock } from '@zelto/izipay-mock';
import { spawn } from 'bun';
import { and, eq } from 'drizzle-orm';
import {
  createPublicClient,
  type Hex,
  http,
  keccak256,
  maxUint256,
  parseAbi,
  parseEventLogs,
  parseUnits,
  toHex,
} from 'viem';
import { setupE2e, writePrivate } from './lib/e2e-env';

const ROOT = join(import.meta.dir, '..');
const escrowAbi = parseAbi([
  'function open(bytes32 cardRef, uint256 amount, uint256 maxTotal, bytes32 orderRef) returns (uint256)',
  'function quote(uint256 amount) view returns (uint256 cost, uint256 fee, uint256 total)',
]);
const erc20 = parseAbi([
  'function approve(address spender, uint256 amount) returns (bool)',
  'function balanceOf(address) view returns (uint256)',
  'event Transfer(address indexed from, address indexed to, uint256 value)',
]);

async function main() {
  const env = await setupE2e('m5', ['CREATE2_DEPLOYER']);
  const { publicClient, relayer, log } = env;
  const me = relayer.account.address;
  let timeOffsetMs = 0; // local mode fast-forwards the chain clock; the filler must see the same time
  const now = () => new Date(Date.now() + timeOffsetMs);

  // 1. contracts: testnet record, or a fresh deploy onto the local clone
  let d: ZeltoDeployment;
  if (env.mode === 'testnet') {
    d = deploymentFor(46630);
  } else {
    const file = 'deployments/local-46630.json';
    const forge = spawn(
      ['forge', 'script', 'script/DeployTestnet.s.sol', '--rpc-url', env.rpc, '--broadcast'],
      {
        cwd: join(ROOT, 'contracts'),
        env: { ...process.env, ZELTO_TESTNET_RELAYER_KEY: env.relayerKey, DEPLOYMENTS_FILE: file },
        stdout: 'ignore',
        stderr: 'pipe',
      },
    );
    if ((await forge.exited) !== 0)
      throw new Error(`local deploy failed: ${await new Response(forge.stderr).text()}`);
    d = (await Bun.file(join(ROOT, 'contracts', file)).json()) as ZeltoDeployment;
  }
  log(`escrow ${d.reloadEscrow}, splitter ${d.feeSplitter}, from block ${d.startBlock}`);

  // 2. database, izipay sandbox, API webhook endpoint
  const db = await testDb();
  await db.reset();
  const HOOK = `whsec_m5_${crypto.randomUUID()}`;
  const KEY = 'izpk_test_m5';
  const SECRET = `izps_test_m5_${crypto.randomUUID()}`;
  const api = createApp(
    {
      db: db.db,
      verify: async () => false,
      jwtSecret: new TextEncoder().encode('m5-unused-secret-m5-unused-secret-123'),
      domain: 'app.zelto.test',
      uri: 'https://app.zelto.test',
      chainId: d.chainId,
    },
    { izipayWebhookSecret: HOOK },
  );
  const apiServer = Bun.serve({ port: 0, hostname: '127.0.0.1', fetch: api.fetch });
  const mock = createMock({
    port: 0,
    apiKey: KEY,
    apiSecret: SECRET,
    webhookUrl: `http://127.0.0.1:${apiServer.port}/webhooks/izipay`,
    webhookSecret: HOOK,
    stepDelayMs: 500,
  });
  const izipay = new IzipayClient({
    baseUrl: `${mock.url}/api/v1`,
    apiKey: KEY,
    apiSecret: SECRET,
    sandbox: true,
  });
  const payer = sandboxPayer(izipay);

  // 3. indexer and filler, running continuously like in production
  const indexerClient = createPublicClient({
    chain: publicClient.chain,
    transport: http(env.rpc, { batch: true }),
  });
  const indexer = new Indexer(db.db, viemSource(indexerClient), d);
  while ((await indexer.poll())?.to !== indexer.position.lastHead) {}
  const stopIndexer = indexer.run(250, undefined, (e) => console.error('[m5] indexer', e));
  const filler = new Filler(
    { db: db.db, izipay, payer, escrow: viemEscrow(publicClient, relayer, d.reloadEscrow) },
    { marginMs: 2 * 60_000, now, log: (m) => log(`filler: ${m}`) },
  );
  const stopFiller = filler.run(500, (e) => console.error('[m5] filler', e));

  const until = async (what: string, cond: () => Promise<boolean>, ms = 120_000) => {
    const t0 = Date.now();
    while (!(await cond())) {
      if (Date.now() - t0 > ms) throw new Error(`timed out waiting for ${what}`);
      await Bun.sleep(250);
    }
  };
  const topupOf = async (id: bigint) =>
    (await db.db.select().from(cardTopups).where(eq(cardTopups.orderId, id)))[0];
  const orderOf = async (id: bigint) =>
    (await db.db.select().from(reloadOrders).where(eq(reloadOrders.id, id)))[0];

  try {
    // 4. a card for the account (here the relayer EOA plays the user), issued through the sandbox
    const card = await issueCardFor(
      { db: db.db, izipay, payer },
      { account: me, email: 'm5@relay.zelto.test' },
    );
    await until(
      'card.issued',
      async () => (await db.db.select().from(cards).where(eq(cards.id, card.cardId)))[0]?.status === 'issued',
    );
    log(`card ${card.providerCardId} issued, cardRef ${card.cardRef}`);

    await env.mint(me, parseUnits('200', 6));
    await publicClient.waitForTransactionReceipt({
      hash: await relayer.writeContract({
        address: d.usdc,
        abi: erc20,
        functionName: 'approve',
        args: [d.reloadEscrow, maxUint256],
      }),
    });
    const open = async (usd: string) => {
      const amount = parseUnits(usd, 6);
      const [, , maxTotal] = await publicClient.readContract({
        address: d.reloadEscrow,
        abi: escrowAbi,
        functionName: 'quote',
        args: [amount],
      });
      const hash = await relayer.writeContract({
        address: d.reloadEscrow,
        abi: escrowAbi,
        functionName: 'open',
        args: [card.cardRef, amount, maxTotal, keccak256(toHex(`m5-${usd}-${Date.now()}`))],
      });
      const receipt = await publicClient.waitForTransactionReceipt({ hash });
      await until(
        'order indexed',
        async () =>
          (await db.db.select().from(reloadOrders).where(eq(reloadOrders.openedTx, hash))).length > 0,
      );
      const [o] = await db.db.select().from(reloadOrders).where(eq(reloadOrders.openedTx, hash));
      if (!o) throw new Error('order missing');
      return { id: o.id, amount, block: receipt.blockNumber };
    };
    const transfersIn = async (txHash: string) => {
      const r = await publicClient.getTransactionReceipt({ hash: txHash as Hex });
      return parseEventLogs({ abi: erc20, logs: r.logs }).filter(
        (l) => l.address.toLowerCase() === d.usdc.toLowerCase(),
      );
    };

    // A. filled reload
    const [cost, fee] = await publicClient.readContract({
      address: d.reloadEscrow,
      abi: escrowAbi,
      functionName: 'quote',
      args: [parseUnits('20', 6)],
    });
    const a = await open('20');
    log(
      `A: order ${a.id} opened ($20 + cost ${centsToDecimal(cost / 10_000n)} + fee ${centsToDecimal(fee / 10_000n)})`,
    );
    await until('order A filled', async () => (await topupOf(a.id))?.status === 'filled');
    await until('fill indexed', async () => (await orderOf(a.id))?.status === 'filled');
    const ta = await topupOf(a.id);
    const fillTransfers = await transfersIn(ta?.fillTx as string);
    const toSettlement = fillTransfers.find((t) => t.args.to.toLowerCase() === d.operator.toLowerCase())?.args
      .value;
    const toSplitter = fillTransfers.find((t) => t.args.to.toLowerCase() === d.feeSplitter.toLowerCase())
      ?.args.value;
    if (toSettlement !== a.amount + cost || toSplitter !== fee)
      throw new Error('fill did not pay settlement / splitter as quoted');
    const cardBalance = decimalToCents((await izipay.getCard(card.providerCardId)).balanceUsd);
    if (cardBalance < 2_000n || cardBalance > 2_001n)
      throw new Error(`card balance ${cardBalance} cents, expected $20.00`);
    log(
      `A: filled in ${ta?.fillTx}; card +$${centsToDecimal(cardBalance)}; settlement +${toSettlement}; splitter +${toSplitter}`,
    );

    // B. supplier failure -> refund at the deadline
    await fetch(`${mock.url}/__mock/faults`, { method: 'POST', body: JSON.stringify({ faults: ['500'] }) });
    const topupsBefore = mock.state.requests.filter((r) => r.path.endsWith('/topup')).length;
    const balanceBeforeB = await publicClient.readContract({
      address: d.usdc,
      abi: erc20,
      functionName: 'balanceOf',
      args: [me],
    });
    const b = await open('10');
    log(`B: order ${b.id} opened; izipay now answers HTTP 500`);
    await until('order B in review', async () => (await topupOf(b.id))?.status === 'review');
    log(`B: ${(await topupOf(b.id))?.note}`);
    const ob = await orderOf(b.id);
    if (!ob) throw new Error('order B missing');
    if (env.mode === 'local') {
      const wait = Math.ceil((ob.deadline.getTime() - Date.now()) / 1000) + 2;
      await fetch(env.rpc, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'evm_increaseTime', params: [wait] }),
      });
      await fetch(env.rpc, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'evm_mine', params: [] }),
      });
      timeOffsetMs += wait * 1000;
      log(`B: chain clock moved ${wait} s past the deadline`);
    } else {
      log(`B: waiting for the deadline (${ob.deadline.toISOString()})`);
    }
    await until('order B refunded', async () => (await orderOf(b.id))?.status === 'refunded', 8 * 60_000);
    const [refundLog] = await db.db
      .select()
      .from(chainLogs)
      .where(and(eq(chainLogs.event, 'ReloadRefunded'), eq(chainLogs.contract, 'reloadEscrow')));
    const refundTransfers = await transfersIn(refundLog?.txHash as string);
    const [costB, feeB] = await publicClient.readContract({
      address: d.reloadEscrow,
      abi: escrowAbi,
      functionName: 'quote',
      args: [b.amount],
    });
    const refunded = refundTransfers.find((t) => t.args.to.toLowerCase() === me.toLowerCase())?.args.value;
    if (refunded !== b.amount + costB + feeB) throw new Error(`refund ${refunded} != amount + cost + fee`);
    const balanceAfterB = await publicClient.readContract({
      address: d.usdc,
      abi: erc20,
      functionName: 'balanceOf',
      args: [me],
    });
    if (balanceAfterB !== balanceBeforeB) throw new Error('account not made whole after the refund');
    const topupAttempts = mock.state.requests.filter((r) => r.path.endsWith('/topup')).length - topupsBefore;
    if (topupAttempts !== 1)
      throw new Error(`expected exactly one top-up attempt for B, saw ${topupAttempts}`);
    log(`B: refunded in full in ${refundLog?.txHash} (${refunded}); one top-up attempt, never retried`);

    const summary = {
      mode: env.mode,
      at: new Date().toISOString(),
      escrow: d.reloadEscrow,
      filled: {
        order: String(a.id),
        fillTx: ta?.fillTx,
        cardCreditCents: String(cardBalance),
        toSettlement: String(toSettlement),
        toSplitter: String(toSplitter),
      },
      refunded: { order: String(b.id), refundTx: refundLog?.txHash, amount: String(refunded), topupAttempts },
    };
    log('M5 passed: end-to-end reload on the sandbox, refund path proven');
    console.log(JSON.stringify(summary, null, 2));
    if (env.mode === 'testnet') writePrivate('testnet-m5-last-run.json', summary);
  } finally {
    await stopFiller();
    await stopIndexer();
    mock.stop();
    apiServer.stop(true);
    await db.close();
    env.close();
  }
}

await main().catch((e) => {
  console.error('[m5] FAILED:', e instanceof Error ? e.message : e);
  process.exit(1);
});
