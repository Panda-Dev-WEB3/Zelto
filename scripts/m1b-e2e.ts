/**
 * M1b end to end: the Google/Apple second signer, an ECDSA key standing in for MetaMask Embedded Wallets.
 *
 *   bun run test:local:m1b    local anvil carrying Robinhood testnet 46630's contract code (CI)
 *   bun run m1b:testnet       the real Robinhood testnet; a fresh account each run; keys and result in private/
 *
 * Steps:
 *  1. a passkey account deploys and sends
 *  2. the passkey installs the second key
 *  3. the second key alone sends
 *  4. the second key signs ERC-1271
 *  5. an unknown key is rejected
 *  6. recovery: the second key replaces the "lost" passkey
 *  7. the new passkey sends from the same address, the old passkey is rejected, and the second key still sends
 */
import {
  buildUserOp,
  createEcdsaSignerAccount,
  createPasskeyAccount,
  ENTRYPOINT,
  installValidatorCall,
  KERNEL_EXECUTE_SELECTOR,
  kernelAdminAbi,
  newSoftPasskey,
  replaceRootValidatorCalls,
  type SmartAccountLike,
  sendCalls,
  toSoftWebAuthnKey,
  toZeltoEcdsaValidator,
  toZeltoPasskeyValidator,
  validatorId,
} from '@zelto/account';
import { INFRA } from '@zelto/chain';
import { type Address, encodeFunctionData, erc20Abi, formatUnits, parseUnits } from 'viem';
import { getUserOperationHash } from 'viem/account-abstraction';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { setupE2e, writePrivate } from './lib/e2e-env';

async function main() {
  const env = await setupE2e('m1b', [
    'ENTRYPOINT_V07',
    'KERNEL_V3_3_IMPL',
    'KERNEL_V3_3_FACTORY',
    'KERNEL_META_FACTORY',
    'WEBAUTHN_VALIDATOR_V003',
    'P256_VERIFIER_FALLBACK',
    'ECDSA_VALIDATOR',
    'CREATE2_DEPLOYER',
  ]);
  const { publicClient, bundler, usdc, log } = env;
  const usePrecompiled = env.rip7212 && !env.forceFallback;

  const transfer = (to: Address, amount: string) => ({
    to: usdc,
    data: encodeFunctionData({ abi: erc20Abi, functionName: 'transfer', args: [to, parseUnits(amount, 6)] }),
  });

  /** Sends `amount` tUSDC to the relayer and checks both balances moved by exactly that much. */
  const sendAndCheck = async (label: string, account: SmartAccountLike, amount: string) => {
    const to = env.relayer.account.address;
    const value = parseUnits(amount, 6);
    const [a0, r0] = await Promise.all([env.balanceOf(account.address), env.balanceOf(to)]);
    const res = await sendCalls(publicClient, bundler, account, [transfer(to, amount)]);
    const [a1, r1] = await Promise.all([env.balanceOf(account.address), env.balanceOf(to)]);
    if (a0 - a1 !== value || r1 - r0 !== value) throw new Error(`${label}: balance mismatch`);
    log(`${label}: sent ${amount} tUSDC (${res.txHash})`);
  };

  /** Expects the UserOp to be rejected at validation with AA24 (signature error). */
  const expectAA24 = async (label: string, fn: () => Promise<unknown>) => {
    try {
      await fn();
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      if (msg.includes('AA24')) return log(`${label}: rejected with AA24 as expected`);
      throw new Error(`${label}: expected AA24, got: ${msg.slice(0, 400)}`);
    }
    throw new Error(`${label}: UserOp was accepted but should have been rejected`);
  };

  try {
    // 1. passkey account, deployed by its first send
    const passkeyA = newSoftPasskey();
    const keyA = toSoftWebAuthnKey(passkeyA, () => usePrecompiled);
    const account = await createPasskeyAccount(publicClient, keyA);
    log(`passkey account ${account.address}`);
    await env.mint(account.address, parseUnits('100', 6));
    await sendAndCheck('passkey A deploys + sends', account, '1');

    // 2. the passkey installs the second signer
    const secondKey = generatePrivateKey();
    const signer = privateKeyToAccount(secondKey);
    const ecdsa = await toZeltoEcdsaValidator(publicClient, signer);
    await sendCalls(publicClient, bundler, account, [
      installValidatorCall(account.address, INFRA.ECDSA_VALIDATOR, await ecdsa.getEnableData()),
    ]);
    const allowed = await publicClient.readContract({
      address: account.address,
      abi: kernelAdminAbi,
      functionName: 'isAllowedSelector',
      args: [validatorId(INFRA.ECDSA_VALIDATOR), KERNEL_EXECUTE_SELECTOR],
    });
    if (!allowed) throw new Error('ECDSA validator was not granted execute');
    log(`second signer ${signer.address} installed by the passkey`);

    // 3. the second signer alone sends USDC
    const ecdsaAccount = await createEcdsaSignerAccount(publicClient, signer, account.address);
    if (ecdsaAccount.address !== account.address)
      throw new Error('ECDSA account resolved to another address');
    await sendAndCheck('second signer sends', ecdsaAccount, '2');

    // 4. ERC-1271: the second signer signs for the account
    const message = 'zelto m1b';
    const signature = await ecdsaAccount.signMessage({ message });
    if (!(await publicClient.verifyMessage({ address: account.address, message, signature })))
      throw new Error('ERC-1271 signature from the second signer did not verify');
    log('ERC-1271 signature from the second signer verifies');

    // 5. a key that was never installed is rejected
    const stranger = privateKeyToAccount(generatePrivateKey());
    await expectAA24('unknown key', async () => {
      const op = await buildUserOp(publicClient, ecdsaAccount, [transfer(stranger.address, '1')]);
      const hash = getUserOperationHash({
        userOperation: op,
        entryPointAddress: ENTRYPOINT.address,
        entryPointVersion: '0.7',
        chainId: publicClient.chain.id,
      });
      op.signature = await stranger.signMessage({ message: { raw: hash } });
      return bundler.send(op);
    });

    // 6. recovery: passkey A is "lost"; the second signer installs passkey B as the new root key
    const passkeyB = newSoftPasskey();
    const keyB = toSoftWebAuthnKey(passkeyB, () => usePrecompiled);
    const validatorB = await toZeltoPasskeyValidator(publicClient, keyB);
    await sendCalls(
      publicClient,
      bundler,
      ecdsaAccount,
      replaceRootValidatorCalls(account.address, {
        root: INFRA.WEBAUTHN_VALIDATOR_V003,
        interim: INFRA.ECDSA_VALIDATOR,
        newRootData: await validatorB.getEnableData(),
      }),
      { callGasLimit: 1_000_000n },
    );
    const root = await publicClient.readContract({
      address: account.address,
      abi: kernelAdminAbi,
      functionName: 'rootValidator',
    });
    if (root.toLowerCase() !== validatorId(INFRA.WEBAUTHN_VALIDATOR_V003))
      throw new Error(`root validator after recovery is ${root}`);
    log('recovery: the second signer installed passkey B as root');

    // 7. passkey B sends from the same address; passkey A is rejected; the second signer still sends
    const accountB = await createPasskeyAccount(publicClient, keyB, 0n, account.address);
    await sendAndCheck('passkey B sends', accountB, '3');
    const accountA = await createPasskeyAccount(publicClient, keyA, 0n, account.address);
    await expectAA24('old passkey A', () =>
      sendCalls(publicClient, bundler, accountA, [transfer(account.address, '1')]),
    );
    await sendAndCheck('second signer still sends', ecdsaAccount, '1');

    const summary = {
      mode: env.mode,
      chainId: publicClient.chain.id,
      at: new Date().toISOString(),
      usePrecompiled,
      account: account.address,
      secondSigner: signer.address,
      accountBalance: formatUnits(await env.balanceOf(account.address), 6),
    };
    log('M1b passed');
    console.log(JSON.stringify(summary, null, 2));
    if (env.mode === 'testnet')
      writePrivate('testnet-m1b-last-run.json', { ...summary, passkeyA, passkeyB, secondKey });
  } finally {
    env.close();
  }
}

await main().catch((e) => {
  console.error('[m1b] FAILED:', e instanceof Error ? e.message : e);
  process.exit(1);
});
