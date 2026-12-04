/**
 * Shared setup for the end-to-end scripts: a chain (local clone of Robinhood testnet 46630, or the real testnet
 * with `--testnet`), a funded relayer, the self-bundler, infra checks, the RIP-7212 probe and MockUSDC.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { SelfBundler } from '@zelto/account';
import {
  deployCreate2,
  INFRA,
  type InfraName,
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
  erc20Abi,
  formatUnits,
  getContractAddress,
  type Hex,
  http,
  keccak256,
  parseAbi,
} from 'viem';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';

export const ROOT = join(import.meta.dir, '..', '..');
export type Mode = 'local' | 'testnet';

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

function mockUsdcInitCode(): Hex {
  const artifact = join(ROOT, 'contracts', 'out', 'MockUSDC.sol', 'MockUSDC.json');
  if (!existsSync(artifact)) throw new Error('contracts/out missing: run `forge build` in contracts/ first');
  return JSON.parse(readFileSync(artifact, 'utf8')).bytecode.object as Hex;
}

/** Writes JSON to git-ignored private/ (testnet keys and run results never go in git). */
export function writePrivate(file: string, data: unknown): void {
  mkdirSync(join(ROOT, 'private'), { recursive: true });
  writeFileSync(join(ROOT, 'private', file), `${JSON.stringify(data, null, 2)}\n`);
}

export async function setupE2e(name: string, requiredInfra: InfraName[]) {
  const mode: Mode = process.argv.includes('--testnet') ? 'testnet' : 'local';
  const log = (...a: unknown[]) => console.log(`[${name}]`, ...a);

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
  const close = () => anvil?.kill();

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

    await requireInfra(publicClient, requiredInfra);
    const p256 = await probeRip7212(publicClient);
    log(`RIP-7212 precompile: ${p256.present ? 'present' : 'absent (Solidity P-256 fallback)'}`);
    const forceFallback = process.env.ZELTO_P256_FALLBACK === '1';
    if (forceFallback) log('forcing the Solidity P-256 verifier (usePrecompiled=false)');

    const deployed = await deployCreate2(publicClient, relayer, zeltoSalt('MockUSDC.v1'), mockUsdcInitCode());
    const usdc = deployed.address;
    log(`MockUSDC ${usdc} ${deployed.deployed ? `deployed in ${deployed.txHash}` : '(already deployed)'}`);

    const balanceOf = (a: Address) =>
      publicClient.readContract({ address: usdc, abi: erc20Abi, functionName: 'balanceOf', args: [a] });
    const mint = async (to: Address, amount: bigint) => {
      const hash = await relayer.writeContract({
        address: usdc,
        abi: parseAbi(['function mint(address to, uint256 amount)']),
        functionName: 'mint',
        args: [to, amount],
      });
      const r = await publicClient.waitForTransactionReceipt({ hash });
      if (r.status !== 'success') throw new Error(`mint reverted: ${hash}`);
      log(`minted ${formatUnits(amount, 6)} tUSDC to ${to} (${hash})`);
    };

    return {
      mode,
      chain,
      publicClient,
      relayer,
      bundler: new SelfBundler(publicClient, relayer),
      usdc,
      rip7212: p256.present,
      forceFallback,
      balanceOf,
      mint,
      log,
      close,
      /** In memory only (never printed): lets a script run forge against the same chain as this relayer. */
      relayerKey,
      rpc,
    };
  } catch (e) {
    close();
    throw e;
  }
}

export type E2eEnv = Awaited<ReturnType<typeof setupE2e>>;
