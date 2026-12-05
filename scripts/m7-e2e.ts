/**
 * M7 done-when: "simulated week pays the right leaves, pro-rata scaling tested".
 *
 *   bun run test:local:m7          anvil clone of 46630 + contracts deployed there (CI): post, wait 24 h, claim all,
 *                                  double claim refused, expiry returns the unclaimed rest to the pool
 *   bun run m7:testnet             Robinhood testnet 46630: post both epochs, check every proof against the chain,
 *                                  claims refused inside the 24 h challenge window; saves the claims to private/
 *   bun run m7:testnet -- --claim  the next day: claim everything saved by the run above, double claim refused
 * Needs Postgres (docker compose up -d db); uses the zelto_test database.
 *
 * The simulated weeks: three passkey accounts at REAL ZELTStaking tiers 0 / 2 / 3 (tZELT locked for 31 days).
 *   A buys 100 + 50, gets 20 refunded, tops up 500 (never counts) and has a pending 70 (not settled)
 *   B buys 200; C buys 1,000
 *   epoch N   (last week, pool exactly 24.30): A 1.30, B 3.00, C 20.00 (1% x 1 / 1.5 / 2)
 *   epoch N+1 (this week, pool 12.15 for 24.30 owed): every leaf scaled by 50%: A 0.65, B 1.50, C 10.00
 */
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  cashbackDistributorAbi,
  claimCashbackCalls,
  createPasskeyAccount,
  newSoftPasskey,
  type SoftPasskeyData,
  sendCalls,
  toSoftWebAuthnKey,
} from '@zelto/account';
import { appRouter, createApp } from '@zelto/api';
import { IzipayClient } from '@zelto/cards';
import {
  type DistributorPort,
  expireDue,
  leafHash,
  runWeek,
  stakingTiers,
  verifyProof,
  viemDistributor,
  weekStartOf,
} from '@zelto/cashback';
import { deploymentFor, type ZeltoDeployment } from '@zelto/chain';
import { cards, cashbackClaims, cashbackEpochs } from '@zelto/db';
import { testDb } from '@zelto/db/testing';
import { issueCardFor, sandboxPayer } from '@zelto/filler';
import { Indexer, viemSource } from '@zelto/indexer';
import { createMock } from '@zelto/izipay-mock';
import { spawn } from 'bun';
import { eq, gte } from 'drizzle-orm';
import {
  type Address,
  createPublicClient,
  encodeFunctionData,
  erc20Abi,
  formatUnits,
  type Hex,
  http,
  parseAbi,
  parseUnits,
} from 'viem';
import { type E2eEnv, ROOT, setupE2e, writePrivate } from './lib/e2e-env';

const STATE_FILE = join(ROOT, 'private', 'testnet-m7-claims.json');
const DAY = 86_400;
const distributorViewAbi = parseAbi([
  'struct Epoch { bytes32 root; uint128 total; uint128 claimed; uint64 claimableAt; uint8 status; }',
  'function epochs(uint256 epoch) view returns (Epoch)',
  'function lastEpoch() view returns (uint256)',
  'function leaf(uint256 epoch, address account, uint256 amount) pure returns (bytes32)',
]);
const zeltAbi = parseAbi(['function mint(address to, uint256 amount)']);
const stakingAbi = parseAbi(['function stake(uint256 amount, uint64 lockedUntil)']);

type SavedClaim = { label: string; account: Address; epoch: string; amount: string; proof: Hex[] };
type Saved = {
  distributor: Address;
  usdc: Address;
  claimableAt: number;
  passkeys: Record<string, SoftPasskeyData>;
  claims: SavedClaim[];
};

const rpc = (url: string, method: string, params: unknown[] = []) =>
  fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
  }).then((r) => r.json());

async function main() {
  const env = await setupE2e('m7', [
    'ENTRYPOINT_V07',
    'KERNEL_V3_3_IMPL',
    'KERNEL_V3_3_FACTORY',
    'KERNEL_META_FACTORY',
    'WEBAUTHN_VALIDATOR_V003',
    'P256_VERIFIER_FALLBACK',
    'CREATE2_DEPLOYER',
  ]);
  try {
    if (process.argv.includes('--claim')) await claimSaved(env);
    else await simulate(env);
  } finally {
    env.close();
  }
}

/** Refused at simulation with the named custom error (nothing is sent). */
async function refused(env: E2eEnv, what: string, error: string, f: () => Promise<unknown>) {
  try {
    await f();
  } catch (e) {
    const m = e instanceof Error ? e.message : String(e);
    if (!m.includes(error)) throw new Error(`${what}: failed, but not with ${error}: ${m.slice(0, 300)}`);
    env.log(`refused: ${what} (${error})`);
    return;
  }
  throw new Error(`${what}: NOT REFUSED`);
}

const claimDirect = async (env: E2eEnv, distributor: Address, c: SavedClaim) => {
  const { request } = await env.publicClient.simulateContract({
    account: env.relayer.account,
    address: distributor,
    abi: cashbackDistributorAbi,
    functionName: 'claim',
    args: [BigInt(c.epoch), c.account, BigInt(c.amount), c.proof],
  });
  const hash = await env.relayer.writeContract(request);
  const r = await env.publicClient.waitForTransactionReceipt({ hash });
  if (r.status !== 'success') throw new Error(`claim reverted: ${hash}`);
  return hash;
};

/**
 * Claims: C's (both epochs) in ONE passkey-signed UserOp built with claimCashbackCalls; A's and B's submitted by the
 * relayer (anyone may submit a claim, the USDC always goes to the account). `skip` leaves claims unclaimed.
 */
async function claimAll(
  env: E2eEnv,
  distributor: Address,
  claims: SavedClaim[],
  passkeyC: SoftPasskeyData,
  skip: (c: SavedClaim) => boolean = () => false,
) {
  const todo = claims.filter((c) => !skip(c));
  const owed = new Map<Address, bigint>();
  for (const c of todo) owed.set(c.account, (owed.get(c.account) ?? 0n) + BigInt(c.amount));
  const before = new Map<Address, bigint>();
  for (const a of owed.keys()) before.set(a, await env.balanceOf(a));

  const accountC = await createPasskeyAccount(
    env.publicClient,
    toSoftWebAuthnKey(passkeyC, () => env.rip7212 && !env.forceFallback),
  );
  const mine = todo.filter((c) => c.label === 'C');
  const op = await sendCalls(
    env.publicClient,
    env.bundler,
    accountC,
    claimCashbackCalls(
      distributor,
      accountC.address,
      mine.map((c) => ({ epoch: BigInt(c.epoch), amount: BigInt(c.amount), proof: c.proof })),
    ),
  );
  env.log(`C claimed epochs ${mine.map((c) => c.epoch).join(' + ')} in one UserOp (${op.userOpHash})`);
  for (const c of todo.filter((c) => c.label !== 'C')) {
    env.log(
      `${c.label} epoch ${c.epoch}: claimed by the relayer (${await claimDirect(env, distributor, c)})`,
    );
  }
  for (const [a, amount] of owed) {
    const got = (await env.balanceOf(a)) - (before.get(a) as bigint);
    if (got !== amount) throw new Error(`${a} received ${got}, expected ${amount}`);
  }
  env.log(
    `balances: ${[...owed].map(([a, v]) => `${claims.find((c) => c.account === a)?.label} +${formatUnits(v, 6)}`).join(', ')} USDC, exact`,
  );
  const first = todo[0] as SavedClaim;
  await refused(env, `double claim (${first.label}, epoch ${first.epoch})`, 'AlreadyClaimed', () =>
    claimDirect(env, distributor, first),
  );
}

async function simulate(env: E2eEnv) {
  const { publicClient, relayer, log } = env;
  const chainNow = async () => Number((await publicClient.getBlock()).timestamp);

  let d: ZeltoDeployment;
  if (env.mode === 'testnet') d = deploymentFor(46630);
  else {
    const file = 'deployments/local-46630.json';
    const p = spawn(['forge', 'script', 'script/DeployTestnet.s.sol', '--rpc-url', env.rpc, '--broadcast'], {
      cwd: join(ROOT, 'contracts'),
      env: { ...process.env, ZELTO_TESTNET_RELAYER_KEY: env.relayerKey, DEPLOYMENTS_FILE: file },
      stdout: 'ignore',
      stderr: 'pipe',
    });
    if ((await p.exited) !== 0) throw new Error(`deploy failed: ${await new Response(p.stderr).text()}`);
    d = (await Bun.file(join(ROOT, 'contracts', file)).json()) as ZeltoDeployment;
  }
  if (d.usdc.toLowerCase() !== env.usdc.toLowerCase()) throw new Error('deployment USDC is not MockUSDC');
  const distributorAddr = d.cashbackDistributor as Address;

  // services: database, izipay sandbox + webhook endpoint, indexer
  const db = await testDb();
  await db.reset();
  const HOOK = `whsec_m7_${crypto.randomUUID()}`;
  const KEY = 'izpk_test_m7';
  const SECRET = `izps_test_m7_${crypto.randomUUID()}`;
  const auth = {
    db: db.db,
    verify: async () => false,
    jwtSecret: new TextEncoder().encode('m7-unused-secret-m7-unused-secret-123'),
    domain: 'app.zelto.test',
    uri: 'https://app.zelto.test',
    chainId: d.chainId,
  };
  const apiServer = Bun.serve({
    port: 0,
    hostname: '127.0.0.1',
    fetch: createApp(auth, { izipayWebhookSecret: HOOK }).fetch,
  });
  const mock = createMock({
    port: 0,
    apiKey: KEY,
    apiSecret: SECRET,
    webhookUrl: `http://127.0.0.1:${apiServer.port}/webhooks/izipay`,
    webhookSecret: HOOK,
    stepDelayMs: 200,
  });
  const izipay = new IzipayClient({
    baseUrl: `${mock.url}/api/v1`,
    apiKey: KEY,
    apiSecret: SECRET,
    sandbox: true,
  });
  const payer = sandboxPayer(izipay);
  const indexer = new Indexer(
    db.db,
    viemSource(createPublicClient({ chain: publicClient.chain, transport: http(env.rpc, { batch: true }) })),
    d,
  );
  while ((await indexer.poll())?.to !== indexer.position.lastHead) {}
  const stopIndexer = indexer.run(250, undefined, (e) => console.error('[m7] indexer', e));
  const until = async (what: string, cond: () => Promise<boolean>, ms = 120_000) => {
    const t0 = Date.now();
    while (!(await cond())) {
      if (Date.now() - t0 > ms) throw new Error(`timed out waiting for ${what}`);
      await Bun.sleep(250);
    }
  };

  try {
    // 1. three passkey accounts at real staking tiers 0 / 2 / 3
    const passkeys = { A: newSoftPasskey(), B: newSoftPasskey(), C: newSoftPasskey() };
    const acct = {} as Record<'A' | 'B' | 'C', Address>;
    const lock = BigInt((await chainNow()) + 31 * DAY);
    for (const [label, stake] of [
      ['A', 0n],
      ['B', parseUnits('10000', 18)],
      ['C', parseUnits('100000', 18)],
    ] as const) {
      const account = await createPasskeyAccount(
        publicClient,
        toSoftWebAuthnKey(passkeys[label], () => env.rip7212 && !env.forceFallback),
      );
      acct[label] = account.address;
      if (stake === 0n) continue;
      await sendCalls(publicClient, env.bundler, account, [
        {
          to: d.zelt,
          data: encodeFunctionData({ abi: zeltAbi, functionName: 'mint', args: [account.address, stake] }),
        },
        {
          to: d.zelt,
          data: encodeFunctionData({ abi: erc20Abi, functionName: 'approve', args: [d.zeltStaking, stake] }),
        },
        {
          to: d.zeltStaking,
          data: encodeFunctionData({ abi: stakingAbi, functionName: 'stake', args: [stake, lock] }),
        },
      ]);
    }
    const tierOf = stakingTiers(publicClient, d.zeltStaking as Address);
    const tiers = [await tierOf(acct.A), await tierOf(acct.B), await tierOf(acct.C)];
    if (tiers.join() !== '0,2,3') throw new Error(`tiers ${tiers}, expected 0,2,3`);
    log(`accounts A ${acct.A} (tier 0), B ${acct.B} (tier 2), C ${acct.C} (tier 3)`);

    // 2. a card each, then two weeks of card activity
    const cardOf = {} as Record<'A' | 'B' | 'C', string>;
    for (const label of ['A', 'B', 'C'] as const) {
      const card = await issueCardFor(
        { db: db.db, izipay, payer },
        { account: acct[label], email: `m7-${label}@relay.zelto.test` },
      );
      cardOf[label] = card.providerCardId;
      await until(
        `card ${label} issued`,
        async () =>
          (await db.db.select().from(cards).where(eq(cards.id, card.cardId)))[0]?.status === 'issued',
      );
    }
    const thisWeek = weekStartOf(new Date());
    const lastWeek = new Date(thisWeek.getTime() - 7 * DAY * 1000);
    const nextWeek = new Date(thisWeek.getTime() + 7 * DAY * 1000);
    const spend = async (
      label: 'A' | 'B' | 'C',
      amount: number,
      date: Date,
      type = 'purchase',
      status = 'success',
    ) => {
      const r = await fetch(`${mock.url}/__mock/spend`, {
        method: 'POST',
        body: JSON.stringify({ card_id: cardOf[label], amount, type, status, merchant: 'M7 Shop', date }),
      });
      if (!r.ok) throw new Error(await r.text());
    };
    for (const date of [new Date(lastWeek.getTime() + 2 * DAY * 1000), new Date()]) {
      await spend('A', 100, date);
      await spend('A', 50, date);
      await spend('A', 20, date, 'refund');
      await spend('A', 500, date, 'topup');
      await spend('A', 70, date, 'purchase', 'pending');
      await spend('B', 200, date);
      await spend('C', 1_000, date);
    }

    // 3. the two weekly runs: sync -> compute against the pool -> save -> post (publisher key)
    const real = viemDistributor(publicClient, relayer, distributorAddr);
    /** The real distributor, its pool topped up to `target` and read as at most `target`. */
    const pool = async (target: bigint): Promise<DistributorPort> => {
      const avail = await real.available();
      if (avail < target) await env.mint(distributorAddr, target - avail);
      return {
        ...real,
        available: async () => [await real.available(), target].sort((x, y) => (x < y ? -1 : 1))[0] as bigint,
      };
    };
    const base =
      (await publicClient.readContract({
        address: distributorAddr,
        abi: distributorViewAbi,
        functionName: 'lastEpoch',
      })) + 1n;
    const expect = (
      r: Awaited<ReturnType<typeof runWeek>>,
      want: Record<'A' | 'B' | 'C', string>,
      scalePpm: number,
    ) => {
      for (const label of ['A', 'B', 'C'] as const) {
        const got = r.leaves.find((l) => l.address === acct[label])?.amount ?? 0n;
        if (got !== parseUnits(want[label], 6))
          throw new Error(`epoch ${r.epoch} ${label}: ${formatUnits(got, 6)}, expected ${want[label]}`);
      }
      if (r.scalePpm !== scalePpm)
        throw new Error(`epoch ${r.epoch}: scale ${r.scalePpm} ppm, expected ${scalePpm}`);
      if (!r.postTx) throw new Error(`epoch ${r.epoch} not posted`);
      log(
        `epoch ${r.epoch}: A ${want.A}, B ${want.B}, C ${want.C} (scale ${r.scalePpm / 10_000}%), posted ${r.postTx}`,
      );
    };
    const r1 = await runWeek(
      { db: db.db, izipay, distributor: await pool(parseUnits('24.3', 6)), tierOf },
      { window: { start: lastWeek, end: thisWeek, epoch: base } },
    );
    expect(r1, { A: '1.3', B: '3', C: '20' }, 1_000_000);
    const r2 = await runWeek(
      { db: db.db, izipay, distributor: await pool(parseUnits('12.15', 6)), tierOf },
      { window: { start: thisWeek, end: nextWeek, epoch: base + 1n } },
    );
    expect(r2, { A: '0.65', B: '1.5', C: '10' }, 500_000);

    // 4. every proof (as served by the API) verifies against the root ON CHAIN, with the contract's own leaf
    const claims: SavedClaim[] = [];
    let claimableAt = 0;
    for (const r of [r1, r2]) {
      const onchain = await publicClient.readContract({
        address: distributorAddr,
        abi: distributorViewAbi,
        functionName: 'epochs',
        args: [r.epoch],
      });
      if (onchain.root !== r.root || onchain.total !== r.total)
        throw new Error(`epoch ${r.epoch}: chain mismatch`);
      claimableAt = Math.max(claimableAt, Number(onchain.claimableAt));
      for (const label of ['A', 'B', 'C'] as const) {
        const p = await appRouter
          .createCaller({ auth, account: acct[label] })
          .cashback.proof({ epoch: Number(r.epoch) });
        const amount = BigInt(p.amount);
        const contractLeaf = await publicClient.readContract({
          address: distributorAddr,
          abi: distributorViewAbi,
          functionName: 'leaf',
          args: [r.epoch, acct[label], amount],
        });
        if (contractLeaf !== leafHash(r.epoch, acct[label], amount)) throw new Error('leaf encoding differs');
        if (!verifyProof(p.proof, onchain.root, contractLeaf))
          throw new Error(`${label} epoch ${r.epoch}: bad proof`);
        claims.push({ label, account: acct[label], epoch: p.epoch, amount: p.amount, proof: p.proof });
      }
    }
    log(
      `6 proofs verified against the on-chain roots; claimable from ${new Date(claimableAt * 1000).toISOString()}`,
    );
    await refused(env, 'claim inside the 24 h challenge window', 'NotClaimable', () =>
      claimDirect(env, distributorAddr, claims[0] as SavedClaim),
    );
    await until(
      'indexer saw both epochs',
      async () =>
        (await db.db.select().from(cashbackEpochs).where(gte(cashbackEpochs.epoch, base))).length === 2,
    );
    const listed = await appRouter.createCaller({ auth, account: acct.C }).cashback.epochs();
    if (
      listed
        .slice(0, 2)
        .map((e) => `${e.epoch}:${e.status}:${e.mine?.amount}`)
        .join() !== `${base + 1n}:posted:10.000000,${base}:posted:20.000000`
    )
      throw new Error(`cashback.epochs: ${JSON.stringify(listed.slice(0, 2))}`);
    log("cashback.epochs lists both epochs with C's share and the on-chain status");

    if (env.mode === 'testnet') {
      const saved: Saved = {
        distributor: distributorAddr,
        usdc: d.usdc as Address,
        claimableAt,
        passkeys,
        claims,
      };
      writePrivate('testnet-m7-claims.json', saved);
      log(
        `saved to private/testnet-m7-claims.json: run \`bun run m7:testnet -- --claim\` after ${new Date(claimableAt * 1000).toISOString()}`,
      );
      log('M7 testnet: PASS (posting and proofs; claims pending the challenge window)');
      return;
    }

    // 5. (local) 24 h later: claim everything except A's second epoch; double claim refused
    await rpc(env.rpc, 'evm_increaseTime', [DAY + 1]);
    await rpc(env.rpc, 'evm_mine');
    const unclaimed = (c: SavedClaim) => c.label === 'A' && c.epoch === String(base + 1n);
    await claimAll(env, distributorAddr, claims, passkeys.C, unclaimed);
    await until('indexer saw 5 claims', async () => (await db.db.select().from(cashbackClaims)).length === 5);
    const mineC = await appRouter.createCaller({ auth, account: acct.C }).cashback.epochs();
    if (!mineC.slice(0, 2).every((e) => e.claimed))
      throw new Error("cashback.epochs does not show C's claims");

    // 6. (local) after 180 days: the keeper's expireDue returns A's unclaimed 0.65 to the pool
    await rpc(env.rpc, 'evm_increaseTime', [180 * DAY]);
    await rpc(env.rpc, 'evm_mine');
    const before = await real.available();
    const expired = await expireDue(db.db, real, new Date((await chainNow()) * 1000));
    const released = (await real.available()) - before;
    if (expired.join() !== `${base},${base + 1n}` || released !== parseUnits('0.65', 6)) {
      throw new Error(`expired ${expired}, released ${formatUnits(released, 6)} (expected 0.65)`);
    }
    log(`expired epochs ${expired.join(' + ')}: ${formatUnits(released, 6)} USDC back in the pool`);
    await refused(env, 'claim after expiry', 'NotClaimable', () =>
      claimDirect(env, distributorAddr, claims.find(unclaimed) as SavedClaim),
    );
    log('M7 local: PASS');
  } finally {
    await stopIndexer();
    mock.stop();
    apiServer.stop(true);
    await db.close();
  }
}

async function claimSaved(env: E2eEnv) {
  if (env.mode !== 'testnet') throw new Error('--claim is for the testnet run');
  if (!existsSync(STATE_FILE))
    throw new Error('no private/testnet-m7-claims.json: run `bun run m7:testnet` first');
  const s = JSON.parse(readFileSync(STATE_FILE, 'utf8')) as Saved;
  const now = Number((await env.publicClient.getBlock()).timestamp);
  if (now < s.claimableAt) throw new Error(`claimable from ${new Date(s.claimableAt * 1000).toISOString()}`);
  await claimAll(env, s.distributor, s.claims, s.passkeys.C as SoftPasskeyData);
  writePrivate('testnet-m7-claims.json', { ...s, claimedAt: new Date().toISOString() });
  env.log('M7 testnet claims: PASS');
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
