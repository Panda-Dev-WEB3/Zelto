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
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  createPasskeyAccount,
  newSoftPasskey,
  type SoftPasskeyData,
  sendCalls,
  toSoftWebAuthnKey,
} from '@zelto/account';
import { robinhoodTestnet } from '@zelto/chain';
import { encodeFunctionData, erc20Abi, formatUnits, parseUnits } from 'viem';
import { type E2eEnv, ROOT, setupE2e, writePrivate } from './lib/e2e-env';

/** The testnet passkey is kept in git-ignored private/ so the account address stays the same between runs. */
function loadPasskey(mode: E2eEnv['mode']): SoftPasskeyData {
  if (mode === 'local') return newSoftPasskey();
  const file = join(ROOT, 'private', 'testnet-passkey.json');
  if (existsSync(file)) return JSON.parse(readFileSync(file, 'utf8'));
  const pk = newSoftPasskey();
  writePrivate('testnet-passkey.json', pk);
  return pk;
}

async function main() {
  const env = await setupE2e('m1', [
    'ENTRYPOINT_V07',
    'KERNEL_V3_3_IMPL',
    'KERNEL_V3_3_FACTORY',
    'KERNEL_META_FACTORY',
    'WEBAUTHN_VALIDATOR_V003',
    'P256_VERIFIER_FALLBACK',
    'CREATE2_DEPLOYER',
  ]);
  const { publicClient, bundler, usdc, balanceOf, log } = env;
  try {
    // passkey account
    const passkey = loadPasskey(env.mode);
    const usePrecompiled = env.rip7212 && !env.forceFallback;
    const webAuthnKey = toSoftWebAuthnKey(passkey, () => usePrecompiled);
    const account = await createPasskeyAccount(publicClient, webAuthnKey);
    const wasDeployed = await account.isDeployed();
    log(`passkey account ${account.address} (${wasDeployed ? 'deployed' : 'counterfactual'})`);

    // fund it with tUSDC
    if ((await balanceOf(account.address)) < parseUnits('50', 6))
      await env.mint(account.address, parseUnits('100', 6));

    // two transfers: the first deploys the account if needed, the second runs on the deployed account
    const recipient = env.relayer.account.address;
    const results = [];
    for (const amount of ['10', '5']) {
      const value = parseUnits(amount, 6);
      const [beforeAcct, beforeRcpt] = await Promise.all([balanceOf(account.address), balanceOf(recipient)]);
      const res = await sendCalls(publicClient, bundler, account, [
        {
          to: usdc,
          data: encodeFunctionData({ abi: erc20Abi, functionName: 'transfer', args: [recipient, value] }),
        },
      ]);
      const [afterAcct, afterRcpt] = await Promise.all([balanceOf(account.address), balanceOf(recipient)]);
      if (beforeAcct - afterAcct !== value || afterRcpt - beforeRcpt !== value)
        throw new Error(`balance mismatch after sending ${amount} tUSDC`);
      log(`sent ${amount} tUSDC via UserOp ${res.userOpHash} in tx ${res.txHash}`);
      results.push({ amount, ...res, actualGasCost: res.actualGasCost.toString() });
    }

    // final checks
    const code = await publicClient.getCode({ address: account.address });
    if (!code || code === '0x') throw new Error('account has no code after UserOps');

    const summary = {
      mode: env.mode,
      chainId: env.chain.id,
      at: new Date().toISOString(),
      rip7212: env.rip7212,
      usePrecompiled,
      mockUsdc: usdc,
      account: account.address,
      accountWasDeployed: wasDeployed,
      accountBalance: formatUnits(await balanceOf(account.address), 6),
      userOps: results,
    };
    log('M1 passed');
    console.log(JSON.stringify(summary, null, 2));
    if (env.mode === 'testnet') {
      writePrivate('testnet-m1-last-run.json', summary);
      log(`account: ${robinhoodTestnet.blockExplorers.default.url}/address/${account.address}`);
    }
  } finally {
    env.close();
  }
}

await main().catch((e) => {
  console.error('[m1] FAILED:', e instanceof Error ? e.message : e);
  process.exit(1);
});
