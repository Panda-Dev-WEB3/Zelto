/**
 * M6 done-when: "session key cannot call anything but `open` to the user's own card".
 *
 *   bun run test:local:m6   anvil clone of 46630 + contracts deployed there (CI)
 *   bun run m6:testnet      Robinhood testnet 46630 (expiry check is local only: it needs a 30-day clock jump)
 * Needs Postgres (docker compose up -d db); uses the zelto_test database.
 *
 * 1. a passkey account turns auto-reload on (AutoReloadPolicy + SessionKeySigner permission, escrow allowance)
 * 2. the keeper sees the card under its floor and opens a reload with the session key; the filler fills it
 * 3. every other use of the session key is rejected AT VALIDATION (EntryPoint AA2x), never merely reverted
 * 4. revoking with the passkey makes the session key useless; (local) so does passing the expiry
 */
import { join } from 'node:path';
import {
  autoReloadPolicyAbi,
  buildSessionUserOp,
  createPasskeyAccount,
  executeSingle,
  installAutoReloadCalls,
  kernelAdminAbi,
  kernelPermissionAbi,
  newSoftPasskey,
  openCalldata,
  permissionId32,
  revokeAutoReloadCalls,
  sendCalls,
  toSoftWebAuthnKey,
  utcDay,
} from '@zelto/account';
import { createApp } from '@zelto/api';
import { decimalToCents, IzipayClient } from '@zelto/cards';
import { deploymentFor, type ZeltoDeployment } from '@zelto/chain';
import { accounts, autoreloadPolicies, cards, cardTopups } from '@zelto/db';
import { testDb } from '@zelto/db/testing';
import { Filler, issueCardFor, sandboxPayer, viemEscrow } from '@zelto/filler';
import { Indexer, viemSource } from '@zelto/indexer';
import { createMock } from '@zelto/izipay-mock';
import { deriveSessionKey, Keeper, permissionIdFor } from '@zelto/keeper';
import { spawn } from 'bun';
import { eq } from 'drizzle-orm';
import {
  type Address,
  concatHex,
  createPublicClient,
  encodeFunctionData,
  erc20Abi,
  type Hex,
  http,
  keccak256,
  pad,
  parseAbi,
  parseUnits,
  toHex,
} from 'viem';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { setupE2e, writePrivate } from './lib/e2e-env';

const ROOT = join(import.meta.dir, '..');

async function main() {
  const env = await setupE2e('m6', [
    'ENTRYPOINT_V07',
    'KERNEL_V3_3_IMPL',
    'KERNEL_V3_3_FACTORY',
    'KERNEL_META_FACTORY',
    'WEBAUTHN_VALIDATOR_V003',
    'P256_VERIFIER_FALLBACK',
    'CREATE2_DEPLOYER',
  ]);
  const { publicClient, relayer, bundler, log } = env;
  const chainNow = async () => Number((await publicClient.getBlock()).timestamp);

  // contracts
  let d: ZeltoDeployment;
  if (env.mode === 'testnet') d = deploymentFor(46630);
  else {
    const file = 'deployments/local-46630.json';
    for (const script of ['script/DeployTestnet.s.sol', 'script/DeployAutoReload.s.sol']) {
      const p = spawn(['forge', 'script', script, '--rpc-url', env.rpc, '--broadcast'], {
        cwd: join(ROOT, 'contracts'),
        env: { ...process.env, ZELTO_TESTNET_RELAYER_KEY: env.relayerKey, DEPLOYMENTS_FILE: file },
        stdout: 'ignore',
        stderr: 'pipe',
      });
      if ((await p.exited) !== 0) throw new Error(`${script} failed: ${await new Response(p.stderr).text()}`);
    }
    d = (await Bun.file(join(ROOT, 'contracts', file)).json()) as ZeltoDeployment;
  }
  const policy = d.autoReloadPolicy as Address;
  const signer = d.sessionKeySigner as Address;
  if (!policy || !signer) throw new Error('auto-reload modules are not deployed');

  // services: database, izipay sandbox + webhook endpoint, indexer, filler
  const db = await testDb();
  await db.reset();
  const HOOK = `whsec_m6_${crypto.randomUUID()}`;
  const KEY = 'izpk_test_m6';
  const SECRET = `izps_test_m6_${crypto.randomUUID()}`;
  const api = createApp(
    {
      db: db.db,
      verify: async () => false,
      jwtSecret: new TextEncoder().encode('m6-unused-secret-m6-unused-secret-123'),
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
  const indexer = new Indexer(
    db.db,
    viemSource(createPublicClient({ chain: publicClient.chain, transport: http(env.rpc, { batch: true }) })),
    d,
  );
  while ((await indexer.poll())?.to !== indexer.position.lastHead) {}
  const stopIndexer = indexer.run(250, undefined, (e) => console.error('[m6] indexer', e));
  const filler = new Filler(
    { db: db.db, izipay, payer, escrow: viemEscrow(publicClient, relayer, d.reloadEscrow) },
    { marginMs: 2 * 60_000, log: (m) => log(`filler: ${m}`) },
  );
  const stopFiller = filler.run(500, (e) => console.error('[m6] filler', e));
  const until = async (what: string, cond: () => Promise<boolean>, ms = 120_000) => {
    const t0 = Date.now();
    while (!(await cond())) {
      if (Date.now() - t0 > ms) throw new Error(`timed out waiting for ${what}`);
      await Bun.sleep(250);
    }
  };

  const refused: string[] = [];
  try {
    // 1. passkey account, funded and deployed, with a card
    const passkey = toSoftWebAuthnKey(newSoftPasskey(), () => env.rip7212 && !env.forceFallback);
    const account = await createPasskeyAccount(publicClient, passkey);
    await env.mint(account.address, parseUnits('300', 6));
    await sendCalls(publicClient, bundler, account, [
      {
        to: d.usdc,
        data: encodeFunctionData({
          abi: erc20Abi,
          functionName: 'transfer',
          args: [relayer.account.address, 1n],
        }),
      },
    ]);
    const card = await issueCardFor(
      { db: db.db, izipay, payer },
      { account: account.address, email: 'm6@relay.zelto.test' },
    );
    await until(
      'card issued',
      async () => (await db.db.select().from(cards).where(eq(cards.id, card.cardId)))[0]?.status === 'issued',
    );
    log(`passkey account ${account.address}, card ${card.providerCardId}`);

    // 2. turn auto-reload on (one passkey-signed UserOp)
    const secret = crypto.getRandomValues(new Uint8Array(32));
    const keyNonce = 1;
    const permissionId = permissionIdFor(account.address, keyNonce);
    const sessionKey = deriveSessionKey(secret, account.address, keyNonce);
    const expiry = (await chainNow()) + 30 * 86_400;
    const rules = {
      escrow: d.reloadEscrow,
      cardRef: card.cardRef,
      floor: parseUnits('50', 6),
      target: parseUnits('100', 6),
      // the caps bound what leaves the account, cost and fee included: a $100 reload costs about $106.37
      maxPerReload: parseUnits('110', 6),
      dailyCap: parseUnits('160', 6),
      expiry,
    };
    await sendCalls(
      publicClient,
      bundler,
      account,
      await installAutoReloadCalls(publicClient, {
        account: account.address,
        deployed: true,
        permissionId,
        policy,
        signer,
        sessionKey: sessionKey.address,
        usdc: d.usdc,
        rules,
      }),
      { callGasLimit: 1_500_000n },
    );
    const [acct] = await db.db.select().from(accounts).where(eq(accounts.address, account.address));
    await db.db.insert(autoreloadPolicies).values({
      accountId: acct?.id as string,
      cardId: card.cardId,
      floor: '50',
      target: '100',
      dailyCap: '160',
      maxPerReload: '110',
      expiresAt: new Date(expiry * 1000),
      permissionId,
      keyNonce,
      sessionKeyAddr: sessionKey.address,
    });
    log(`auto-reload on: permission ${permissionId}, session key ${sessionKey.address}`);

    // 3. the keeper reloads the card with the session key; the filler fills it
    const keeper = new Keeper(
      {
        db: db.db,
        izipay,
        publicClient,
        bundler,
        secret,
        contracts: { reloadEscrow: d.reloadEscrow, usdc: d.usdc, autoReloadPolicy: policy },
      },
      { log: (m) => log(`keeper: ${m}`) },
    );
    const [first] = await keeper.tick();
    if (first?.decision !== 'opened' || first.amount !== parseUnits('100', 6)) {
      throw new Error(
        `keeper did not reload as expected: ${JSON.stringify(first, (_, v) => (typeof v === 'bigint' ? String(v) : v))}`,
      );
    }
    await until('auto-reload filled', async () =>
      (await db.db.select().from(cardTopups)).some((t) => t.status === 'filled'),
    );
    const balance = decimalToCents((await izipay.getCard(card.providerCardId)).balanceUsd);
    if (balance < 10_000n) throw new Error(`card balance ${balance} cents, expected $100`);
    const [second] = await keeper.tick();
    if (second?.decision !== 'ok: above floor') throw new Error(`keeper reloaded again: ${second?.decision}`);
    log(`card at $${Number(balance) / 100} (target), keeper now idle`);

    // 4. everything else is rejected at validation
    const day = utcDay(await chainNow());
    const attacker = privateKeyToAccount(generatePrivateKey()).address;
    const send = async (callData: Hex, o: { day?: bigint; key?: typeof sessionKey } = {}) =>
      bundler.send(
        await buildSessionUserOp(publicClient, {
          account: account.address,
          permissionId,
          sessionKey: o.key ?? sessionKey,
          callData,
          day: o.day ?? day,
        }),
      );
    const mustBeRejected = async (
      label: string,
      callData: Hex,
      o: { day?: bigint; key?: typeof sessionKey } = {},
    ) => {
      let res: Awaited<ReturnType<typeof send>> | undefined;
      try {
        res = await send(callData, o);
      } catch (e) {
        const m = e instanceof Error ? e.message : String(e);
        const code = m.match(/AA2\d/)?.[0];
        if (!code) throw new Error(`${label}: failed, but not at validation: ${m.slice(0, 300)}`);
        refused.push(`${label} (${code})`);
        log(`refused: ${label} (${code})`);
        return;
      }
      throw new Error(`${label}: VALIDATION PASSED (success=${res.success}): the session key can do this`);
    };
    /** `open` calldata; the signed maximum defaults to the amount. */
    const open = (cardRef: Hex, usd: string, maxUsd = usd) =>
      openCalldata(
        cardRef,
        parseUnits(usd, 6),
        parseUnits(maxUsd, 6),
        keccak256(toHex(`${cardRef}${usd}${Math.random()}`)),
      );
    const usdcCall = (fn: 'transfer' | 'approve') =>
      encodeFunctionData({ abi: erc20Abi, functionName: fn, args: [attacker, parseUnits('10', 6)] });
    const execMode = (mode: Hex, data: Hex) =>
      encodeFunctionData({
        abi: kernelPermissionAbi,
        functionName: 'execute',
        args: [
          pad(mode, { size: 32, dir: 'right' }),
          concatHex([d.reloadEscrow, pad('0x', { size: 32 }), data]),
        ],
      });

    await mustBeRejected('USDC transfer to an attacker', executeSingle(d.usdc, 0n, usdcCall('transfer')));
    await mustBeRejected('USDC approve to an attacker', executeSingle(d.usdc, 0n, usdcCall('approve')));
    await mustBeRejected(
      'escrow.fill',
      executeSingle(
        d.reloadEscrow,
        0n,
        encodeFunctionData({
          abi: parseAbi(['function fill(uint256,bytes32)']),
          functionName: 'fill',
          args: [1n, keccak256('0x01')],
        }),
      ),
    );
    await mustBeRejected(
      'open for another card',
      executeSingle(d.reloadEscrow, 0n, open(keccak256(toHex('someone-else')), '10')),
    );
    await mustBeRejected(
      'open above maxPerReload',
      executeSingle(d.reloadEscrow, 0n, open(card.cardRef, '110.01')),
    );
    await mustBeRejected(
      'open whose maximum total is above maxPerReload',
      executeSingle(d.reloadEscrow, 0n, open(card.cardRef, '10', '110.01')),
    );
    await mustBeRejected(
      'open whose maximum total is below its amount',
      executeSingle(d.reloadEscrow, 0n, open(card.cardRef, '10', '9.99')),
    );
    await mustBeRejected(
      'open above the daily cap',
      executeSingle(d.reloadEscrow, 0n, open(card.cardRef, '60')),
    );
    await mustBeRejected('batch execution', execMode('0x01', open(card.cardRef, '10')));
    await mustBeRejected('delegatecall', execMode('0xff', open(card.cardRef, '10')));
    await mustBeRejected('open with value', executeSingle(d.reloadEscrow, 1n, open(card.cardRef, '10')));
    await mustBeRejected(
      'self-call: uninstall the passkey',
      executeSingle(
        account.address,
        0n,
        encodeFunctionData({
          abi: kernelAdminAbi,
          functionName: 'uninstallValidation',
          args: [`0x01${'00'.repeat(20)}`, '0x', '0x'],
        }),
      ),
    );
    await mustBeRejected('a day already past', executeSingle(d.reloadEscrow, 0n, open(card.cardRef, '10')), {
      day: day - 1n,
    });
    await mustBeRejected('a future day', executeSingle(d.reloadEscrow, 0n, open(card.cardRef, '10')), {
      day: day + 1n,
    });
    await mustBeRejected('another key', executeSingle(d.reloadEscrow, 0n, open(card.cardRef, '10')), {
      key: privateKeyToAccount(generatePrivateKey()),
    });
    // ERC-1271: the permission cannot sign messages for the account
    const hash = keccak256(toHex('login to some dapp'));
    const sig = concatHex([
      '0x02',
      permissionId,
      '0xff',
      await sessionKey.signMessage({ message: { raw: hash } }),
    ]);
    const erc1271 = await publicClient
      .readContract({
        address: account.address,
        abi: kernelPermissionAbi,
        functionName: 'isValidSignature',
        args: [hash, sig],
      })
      .then(
        (r) => r,
        () => 'reverted',
      );
    if (erc1271 === '0x1626ba7e') throw new Error('ERC-1271: the session key signed for the account');
    refused.push(`ERC-1271 signature (${erc1271})`);
    log(`refused: ERC-1271 signature (${erc1271})`);

    // the day's remaining budget is still exactly what the caps allow (refused ops spent nothing)
    const remaining = await publicClient.readContract({
      address: policy,
      abi: autoReloadPolicyAbi,
      functionName: 'remaining',
      args: [permissionId32(permissionId), account.address, day],
    });
    // the policy counts the first reload's total (cost and fee included), not just its amount
    const [, , firstTotal] = await publicClient.readContract({
      address: d.reloadEscrow,
      abi: parseAbi([
        'function quote(uint256 amount) view returns (uint256 cost, uint256 fee, uint256 total)',
      ]),
      functionName: 'quote',
      args: [parseUnits('100', 6)],
    });
    if (remaining !== rules.dailyCap - firstTotal)
      throw new Error(`remaining today ${remaining}, expected ${rules.dailyCap - firstTotal}`);

    // 5. expiry (local: jump the clock past it) and revocation by the passkey
    if (env.mode === 'local') {
      const snapshot = (await (
        await fetch(env.rpc, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'evm_snapshot', params: [] }),
        })
      ).json()) as { result: string };
      const jump = 31 * 86_400;
      for (const [method, params] of [
        ['evm_increaseTime', [jump]],
        ['evm_mine', []],
      ] as const) {
        await fetch(env.rpc, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
        });
      }
      await mustBeRejected('after expiry', executeSingle(d.reloadEscrow, 0n, open(card.cardRef, '10')), {
        day: utcDay(await chainNow()),
      });
      await fetch(env.rpc, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'evm_revert', params: [snapshot.result] }),
      });
    }
    await sendCalls(publicClient, bundler, account, revokeAutoReloadCalls(account.address, permissionId), {
      callGasLimit: 1_000_000n,
    });
    await mustBeRejected('after revocation', executeSingle(d.reloadEscrow, 0n, open(card.cardRef, '10')));

    const summary = {
      mode: env.mode,
      at: new Date().toISOString(),
      account: account.address,
      permissionId,
      refused,
    };
    log(
      `M6 passed: the session key can only open reloads to the user's own card (${refused.length} other uses refused)`,
    );
    console.log(JSON.stringify(summary, null, 2));
    if (env.mode === 'testnet') writePrivate('testnet-m6-last-run.json', summary);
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
  console.error('[m6] FAILED:', e instanceof Error ? e.message : e);
  process.exit(1);
});
