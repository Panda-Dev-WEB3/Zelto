/**
 * M1 end to end: a passkey Kernel account is deployed counterfactually and sends USDC.
 *
 *   bun run test:local    local anvil carrying Robinhood testnet 46630's contract code (CI). Needs anvil + network.
 *   bun run m1:testnet    the real Robinhood testnet. Needs ZELTO_TESTNET_RELAYER_KEY (funded) in .env.
 *
 * Steps: probe RIP-7212 and infra -> deploy MockUSDC (CREATE2, idempotent) -> derive the passkey account ->
 * mint tUSDC to it -> UserOp 1 deploys the account and transfers -> UserOp 2 transfers from the deployed
 * account -> assert balances and code.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  createPasskeyAccount,
  newSoftPasskey,
  SelfBundler,
  type SoftPasskeyData,
  sendCalls,
  toSoftWebAuthnKey,
} from '@zelto/account';
import {
  deployCreate2,
  INFRA,
  probeRip7212,
  ROBINHOOD_TESTNET_RPC,
  requireInfra,
  robinhoodTestnet,
  withRpc,
  zeltoSalt,
} from '@zelto/chain';
import { type Subprocess, spawn } from 'bun';
import {
  type Address,
  createPublicClient,
  createWalletClient,
  encodeAbiParameters,
  encodeFunctionData,
  erc20Abi,
  formatUnits,
  getContractAddress,
  type Hex,
  http,
  keccak256,
  parseAbi,
  parseUnits,
} from 'viem';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';

const ROOT = join(import.meta.dir, '..');
const mode = process.argv.includes('--testnet') ? 'testnet' : 'local';

const log = (...a: unknown[]) => console.log('[m1]', ...a);

const rpcCall = async (rpc: string, method: string, params: unknown[]) => {
  const r = await fetch(rpc, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
  });
  const j = (await r.json()) as { result?: unknown; error?: { message: string } };
  if (j.error) throw new Error(`${method}: ${j.error.message}`);
  return j.result;
};

/**
 * A local anvil carrying the exact contract code of Robinhood testnet 46630.
 *
 * Why not `anvil --fork-url`: forking an Arbitrum Orbit chain fails on Cancun+ ("Excess blob gas not set",
 * the headers carry no blob fields), and Kernel needs Cancun opcodes. So the infra bytecode is copied with
 * anvil_setCode, plus the one storage slot that matters: the meta factory's approval of the Kernel factory.
 * Osaka includes the P-256 precompile (EIP-7951, same interface as RIP-7212), matching testnet.
 * ZELTO_P256_FALLBACK=1 signs with usePrecompiled=false, to exercise the validator's Solidity P-256 verifier.
 */
async function startLocalClone(port: number): Promise<{ rpc: string; proc: Subprocess }> {
  const proc = spawn(
    [
      'anvil',
      '--port',
      String(port),
      '--chain-id',
      String(robinhoodTestnet.id),
      '--hardfork',
      'osaka',
      '--silent',
    ],
    { stdout: 'ignore', stderr: 'inherit' },
  );
  const rpc = `http://127.0.0.1:${port}`;
  let up = false;
  for (let i = 0; i < 100 && !up; i++) {
    up = await rpcCall(rpc, 'eth_chainId', []).then(
      () => true,
      () => false,
    );
    if (!up) await Bun.sleep(200);
  }
  if (!up) {
    proc.kill();
    throw new Error('anvil did not start');
  }

  const source = createPublicClient({
    transport: http(process.env.ROBINHOOD_TESTNET_RPC_URL ?? ROBINHOOD_TESTNET_RPC),
  });
  const senderCreator = getContractAddress({ from: INFRA.ENTRYPOINT_V07, nonce: 1n });
  for (const address of [...Object.values(INFRA), senderCreator]) {
    const code = await source.getCode({ address });
    if (!code || code === '0x') throw new Error(`no code at ${address} on the source chain`);
    await rpcCall(rpc, 'anvil_setCode', [address, code]);
  }
  // FactoryStaker.approved: mapping(address => bool) at slot 0. Copied from the source chain, not assumed.
  const approvedSlot = keccak256(
    encodeAbiParameters([{ type: 'address' }, { type: 'uint256' }], [INFRA.KERNEL_V3_3_FACTORY, 0n]),
  );
  const approved = await source.getStorageAt({ address: INFRA.KERNEL_META_FACTORY, slot: approvedSlot });
  await rpcCall(rpc, 'anvil_setStorageAt', [INFRA.KERNEL_META_FACTORY, approvedSlot, approved]);
  return { rpc, proc };
}

/** The testnet passkey is kept in git-ignored private/ so the account address stays the same between runs. */
function loadPasskey(): SoftPasskeyData {
  if (mode === 'local') return newSoftPasskey();
  const file = join(ROOT, 'private', 'testnet-passkey.json');
  if (existsSync(file)) return JSON.parse(readFileSync(file, 'utf8'));
  const pk = newSoftPasskey();
  mkdirSync(join(ROOT, 'private'), { recursive: true });
  writeFileSync(file, `${JSON.stringify(pk, null, 2)}\n`);
  return pk;
}

function mockUsdcInitCode(): Hex {
  const artifact = join(ROOT, 'contracts', 'out', 'MockUSDC.sol', 'MockUSDC.json');
  if (!existsSync(artifact)) throw new Error('contracts/out missing: run `forge build` in contracts/ first');
  return JSON.parse(readFileSync(artifact, 'utf8')).bytecode.object as Hex;
}

async function main() {
  let anvil: Subprocess | undefined;
  let rpc = process.env.ROBINHOOD_TESTNET_RPC_URL ?? ROBINHOOD_TESTNET_RPC;
  let relayerKey: Hex;
  if (mode === 'local') {
    const started = await startLocalClone(Number(process.env.ANVIL_PORT ?? 8547));
    anvil = started.proc;
    rpc = started.rpc;
    // Throwaway relayer, funded on the local chain only.
    relayerKey = generatePrivateKey();
    await rpcCall(rpc, 'anvil_setBalance', [privateKeyToAccount(relayerKey).address, '0x8ac7230489e80000']); // 10 ETH
  } else {
    const k = process.env.ZELTO_TESTNET_RELAYER_KEY;
    if (!k?.startsWith('0x')) throw new Error('Set ZELTO_TESTNET_RELAYER_KEY in .env');
    relayerKey = k as Hex;
  }

  try {
    const chain = withRpc(robinhoodTestnet, rpc);
    const publicClient = createPublicClient({ chain, transport: http(rpc) });
    const relayer = createWalletClient({
      chain,
      transport: http(rpc),
      account: privateKeyToAccount(relayerKey),
    });
    log(`mode=${mode} chain=${await publicClient.getChainId()} relayer=${relayer.account.address}`);

    const relayerBalance = await publicClient.getBalance({ address: relayer.account.address });
    log(`relayer balance ${formatUnits(relayerBalance, 18)} ETH`);
    if (relayerBalance === 0n)
      throw new Error('Relayer has no ETH: fund it from the Robinhood testnet faucet');

    // 1. chain checks
    await requireInfra(publicClient, [
      'ENTRYPOINT_V07',
      'KERNEL_V3_3_IMPL',
      'KERNEL_V3_3_FACTORY',
      'KERNEL_META_FACTORY',
      'WEBAUTHN_VALIDATOR_V003',
      'P256_VERIFIER_FALLBACK',
      'CREATE2_DEPLOYER',
    ]);
    const p256 = await probeRip7212(publicClient);
    log(`RIP-7212 precompile: ${p256.present ? 'present' : 'absent (Solidity P-256 fallback)'}`);

    // 2. test token
    const usdc = await deployCreate2(publicClient, relayer, zeltoSalt('MockUSDC.v1'), mockUsdcInitCode());
    log(`MockUSDC ${usdc.address} ${usdc.deployed ? `deployed in ${usdc.txHash}` : '(already deployed)'}`);

    // 3. passkey account
    const passkey = loadPasskey();
    const forceFallback = process.env.ZELTO_P256_FALLBACK === '1';
    if (forceFallback) log('forcing the Solidity P-256 verifier (usePrecompiled=false)');
    const webAuthnKey = toSoftWebAuthnKey(passkey, () => p256.present && !forceFallback);
    const account = await createPasskeyAccount(publicClient, webAuthnKey);
    const wasDeployed = await account.isDeployed();
    log(`passkey account ${account.address} (${wasDeployed ? 'deployed' : 'counterfactual'})`);

    // 4. fund it with tUSDC
    const balanceOf = (a: Address) =>
      publicClient.readContract({
        address: usdc.address,
        abi: erc20Abi,
        functionName: 'balanceOf',
        args: [a],
      });
    if ((await balanceOf(account.address)) < parseUnits('50', 6)) {
      const hash = await relayer.writeContract({
        address: usdc.address,
        abi: parseAbi(['function mint(address to, uint256 amount)']),
        functionName: 'mint',
        args: [account.address, parseUnits('100', 6)],
      });
      await publicClient.waitForTransactionReceipt({ hash });
      log(`minted 100 tUSDC to the account (${hash})`);
    }

    // 5. two transfers: the first deploys the account if needed, the second runs on the deployed account
    const bundler = new SelfBundler(publicClient, relayer);
    const recipient = relayer.account.address;
    const results = [];
    for (const amount of ['10', '5']) {
      const value = parseUnits(amount, 6);
      const [beforeAcct, beforeRcpt] = await Promise.all([balanceOf(account.address), balanceOf(recipient)]);
      const res = await sendCalls(publicClient, bundler, account, [
        {
          to: usdc.address,
          data: encodeFunctionData({ abi: erc20Abi, functionName: 'transfer', args: [recipient, value] }),
        },
      ]);
      const [afterAcct, afterRcpt] = await Promise.all([balanceOf(account.address), balanceOf(recipient)]);
      if (beforeAcct - afterAcct !== value || afterRcpt - beforeRcpt !== value)
        throw new Error(`balance mismatch after sending ${amount} tUSDC`);
      log(`sent ${amount} tUSDC via UserOp ${res.userOpHash} in tx ${res.txHash}`);
      results.push({ amount, ...res, actualGasCost: res.actualGasCost.toString() });
    }

    // 6. final checks
    const code = await publicClient.getCode({ address: account.address });
    if (!code || code === '0x') throw new Error('account has no code after UserOps');

    const summary = {
      mode,
      chainId: chain.id,
      at: new Date().toISOString(),
      rip7212: p256.present,
      usePrecompiled: p256.present && !forceFallback,
      mockUsdc: usdc.address,
      account: account.address,
      accountWasDeployed: wasDeployed,
      accountBalance: formatUnits(await balanceOf(account.address), 6),
      userOps: results,
    };
    log('M1 passed');
    console.log(JSON.stringify(summary, null, 2));
    if (mode === 'testnet') {
      writeFileSync(
        join(ROOT, 'private', 'testnet-m1-last-run.json'),
        `${JSON.stringify(summary, null, 2)}\n`,
      );
      const explorer = robinhoodTestnet.blockExplorers.default.url;
      log(`account: ${explorer}/address/${account.address}`);
    }
  } finally {
    anvil?.kill();
  }
}

await main().catch((e) => {
  console.error('[m1] FAILED:', e instanceof Error ? e.message : e);
  process.exit(1);
});
