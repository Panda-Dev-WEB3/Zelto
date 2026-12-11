/**
 * M4 done-when: "events land in the DB within 1 s on testnet".
 *
 *   docker compose up -d db && bun run m4:testnet
 *
 * Runs the indexer (in-process, 250 ms polling) against Robinhood testnet 46630 and the local database, then sends
 * N reloads to the deployed ReloadEscrow from the funded relayer (filling every second one). For each transaction,
 * latency = time from its receipt arriving here to its row appearing in Postgres. Passes if p95 < 1 s.
 * Results go to private/testnet-m4-last-run.json.
 */
import { deploymentFor, ROBINHOOD_TESTNET_RPC, robinhoodTestnet, withRpc } from '@zelto/chain';
import { chainLogs, connect, indexerState, reloadOrders } from '@zelto/db';
import { runMigrations } from '@zelto/db/migrate';
import { Indexer, viemSource } from '@zelto/indexer';
import { and, eq } from 'drizzle-orm';
import {
  createPublicClient,
  createWalletClient,
  type Hex,
  http,
  keccak256,
  maxUint256,
  parseAbi,
  parseUnits,
  toHex,
} from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { writePrivate } from './lib/e2e-env';

const N = Number(process.env.M4_RELOADS ?? 20);
const log = (...a: unknown[]) => console.log('[m4]', ...a);
const escrowAbi = parseAbi([
  'function open(bytes32 cardRef, uint256 amount, uint256 maxTotal, bytes32 orderRef) returns (uint256)',
  'function quote(uint256 amount) view returns (uint256 cost, uint256 fee, uint256 total)',
  'function fill(uint256 id, bytes32 providerRefHash)',
]);
const usdcAbi = parseAbi([
  'function mint(address to, uint256 amount)',
  'function approve(address spender, uint256 amount) returns (bool)',
  'function allowance(address owner, address spender) view returns (uint256)',
  'function balanceOf(address) view returns (uint256)',
]);

const pct = (xs: number[], p: number) => {
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.ceil((p / 100) * s.length) - 1)] ?? NaN;
};

async function main() {
  if (!process.argv.includes('--testnet')) throw new Error('run with --testnet');
  const key = process.env.ZELTO_TESTNET_RELAYER_KEY as Hex | undefined;
  if (!key?.startsWith('0x')) throw new Error('Set ZELTO_TESTNET_RELAYER_KEY in .env');
  const rpc = process.env.ROBINHOOD_TESTNET_RPC_URL ?? ROBINHOOD_TESTNET_RPC;
  const chain = withRpc(robinhoodTestnet, rpc);
  const publicClient = createPublicClient({ chain, transport: http(rpc) });
  const wallet = createWalletClient({ chain, transport: http(rpc), account: privateKeyToAccount(key) });
  const d = deploymentFor(chain.id);

  await runMigrations();
  const { db, close } = connect();
  // The indexer gets its own client with JSON-RPC batching (head + logs in one round trip).
  const indexerClient = createPublicClient({ chain, transport: http(rpc, { batch: true }) });
  const indexer = new Indexer(db, viemSource(indexerClient), d);

  // Catch up first, so the measurement is about new events only.
  const target = await publicClient.getBlockNumber();
  for (;;) {
    await indexer.poll();
    const [s] = await db.select().from(indexerState).where(eq(indexerState.chainId, chain.id));
    if (s && s.nextBlock > target) break;
  }
  log(`indexer caught up to block ${target}`);
  const debug = process.env.M4_DEBUG === '1';
  const stop = indexer.run(
    250,
    debug ? (r) => console.log('[m4] poll', r ? `${r.from}-${r.to} +${r.inserted}` : 'idle') : undefined,
    (e) => console.error('[m4] indexer error', e),
  );
  const heartbeat = setInterval(() => {
    if (!debug) return;
    const p = indexer.position;
    log(
      `heartbeat: polls ${indexer.polls}, idle ${indexer.idlePolls}, next ${p.nextBlock}, head ${p.lastHead}, stage ${p.stage}`,
    );
  }, 5_000);

  try {
    // Funding and allowance for the relayer (it acts as the account here).
    const me = wallet.account.address;
    const need = parseUnits(String(N * 6), 6);
    if (
      (await publicClient.readContract({
        address: d.usdc,
        abi: usdcAbi,
        functionName: 'balanceOf',
        args: [me],
      })) < need
    ) {
      const h = await wallet.writeContract({
        address: d.usdc,
        abi: usdcAbi,
        functionName: 'mint',
        args: [me, need],
      });
      await publicClient.waitForTransactionReceipt({ hash: h });
    }
    if (
      (await publicClient.readContract({
        address: d.usdc,
        abi: usdcAbi,
        functionName: 'allowance',
        args: [me, d.reloadEscrow],
      })) < need
    ) {
      const h = await wallet.writeContract({
        address: d.usdc,
        abi: usdcAbi,
        functionName: 'approve',
        args: [d.reloadEscrow, maxUint256],
      });
      await publicClient.waitForTransactionReceipt({ hash: h });
    }

    const waitForRow = async (txHash: Hex, kind: 'opened' | 'filled') => {
      for (;;) {
        const rows =
          kind === 'opened'
            ? await db
                .select({ id: reloadOrders.id })
                .from(reloadOrders)
                .where(eq(reloadOrders.openedTx, txHash))
            : await db
                .select({ id: chainLogs.logIndex })
                .from(chainLogs)
                .where(and(eq(chainLogs.txHash, txHash), eq(chainLogs.event, 'ReloadFilled')));
        if (rows.length) return;
        await Bun.sleep(10);
      }
    };

    const samples: { kind: string; tx: Hex; ms: number }[] = [];
    const [, , maxTotal] = await publicClient.readContract({
      address: d.reloadEscrow,
      abi: escrowAbi,
      functionName: 'quote',
      args: [parseUnits('5', 6)],
    });
    for (let i = 0; i < N; i++) {
      const orderRef = keccak256(toHex(`m4-${Date.now()}-${i}`));
      const hash = await wallet.writeContract({
        address: d.reloadEscrow,
        abi: escrowAbi,
        functionName: 'open',
        args: [keccak256(toHex('m4-card')), parseUnits('5', 6), maxTotal, orderRef],
      });
      const receipt = await publicClient.waitForTransactionReceipt({ hash, pollingInterval: 50 });
      const t0 = Date.now();
      await waitForRow(hash, 'opened');
      samples.push({ kind: 'open', tx: hash, ms: Date.now() - t0 });

      if (i % 2 === 0) {
        const [opened] = await db.select().from(reloadOrders).where(eq(reloadOrders.openedTx, hash));
        if (!opened) throw new Error('order row vanished');
        const fh = await wallet.writeContract({
          address: d.reloadEscrow,
          abi: escrowAbi,
          functionName: 'fill',
          args: [opened.id, keccak256(toHex(`m4-provider-${i}`))],
        });
        await publicClient.waitForTransactionReceipt({ hash: fh, pollingInterval: 50 });
        const t1 = Date.now();
        await waitForRow(fh, 'filled');
        samples.push({ kind: 'fill', tx: fh, ms: Date.now() - t1 });
      }
      log(
        `${i + 1}/${N} block ${receipt.blockNumber}: ${samples
          .slice(-1 - (i % 2 === 0 ? 1 : 0))
          .map((s) => `${s.kind} ${s.ms} ms`)
          .join(', ')}`,
      );
    }

    const ms = samples.map((s) => s.ms);
    const summary = {
      at: new Date().toISOString(),
      chainId: chain.id,
      escrow: d.reloadEscrow,
      events: samples.length,
      p50: pct(ms, 50),
      p95: pct(ms, 95),
      max: Math.max(...ms),
      samples,
    };
    writePrivate('testnet-m4-last-run.json', summary);
    log(
      `latency receipt -> DB over ${ms.length} events: p50 ${summary.p50} ms, p95 ${summary.p95} ms, max ${summary.max} ms`,
    );
    if (!(summary.p95 < 1000)) throw new Error(`p95 ${summary.p95} ms is not under 1 s`);
    log('M4 passed: events land in the DB within 1 s on testnet');
  } finally {
    clearInterval(heartbeat);
    await stop();
    await close();
  }
}

await main().catch((e) => {
  console.error('[m4] FAILED:', e instanceof Error ? e.message : e);
  process.exit(1);
});
