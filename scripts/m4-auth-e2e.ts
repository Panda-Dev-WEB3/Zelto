/**
 * M4 sign-in with real Zelto smart accounts, on the local anvil clone of testnet 46630 (or --testnet).
 *
 *   bun run test:local:m4-auth     (needs anvil, forge build, and Postgres: docker compose up -d db)
 *
 * 1. a counterfactual passkey account signs in (ERC-6492 signature, account not deployed yet)
 * 2. the account gets deployed; it signs in again (ERC-1271)
 * 3. the Google/Apple signer is installed and signs in for the same account
 * 4. a stranger's key cannot sign in as the account
 */

import { createTRPCClient, httpLink } from '@trpc/client';
import {
  createEcdsaSignerAccount,
  createPasskeyAccount,
  installValidatorCall,
  newSoftPasskey,
  sendCalls,
  toSoftWebAuthnKey,
  toZeltoEcdsaValidator,
} from '@zelto/account';
import { createApp } from '@zelto/api';
import type { AppRouter } from '@zelto/api/src/router';
import { INFRA } from '@zelto/chain';
import { testDb } from '@zelto/db/testing';
import { type Address, encodeFunctionData, erc20Abi, type Hex, parseUnits } from 'viem';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { setupE2e } from './lib/e2e-env';

async function main() {
  const env = await setupE2e('m4-auth', [
    'ENTRYPOINT_V07',
    'KERNEL_V3_3_IMPL',
    'KERNEL_V3_3_FACTORY',
    'KERNEL_META_FACTORY',
    'WEBAUTHN_VALIDATOR_V003',
    'P256_VERIFIER_FALLBACK',
    'ECDSA_VALIDATOR',
    'CREATE2_DEPLOYER',
  ]);
  const { publicClient, bundler, log } = env;
  const db = await testDb();
  await db.reset();
  const app = createApp({
    db: db.db,
    verify: ({ address, message, signature }) => publicClient.verifyMessage({ address, message, signature }),
    jwtSecret: new TextEncoder().encode('m4-e2e-secret-m4-e2e-secret-m4-e2e!'),
    domain: 'app.zelto.test',
    uri: 'https://app.zelto.test',
    chainId: publicClient.chain.id,
  });
  const api = (token?: string) =>
    createTRPCClient<AppRouter>({
      links: [
        httpLink({
          url: 'http://api.test/trpc',
          fetch: async (input, init) => app.fetch(new Request(input as RequestInfo, init as RequestInit)),
          headers: token ? { authorization: `Bearer ${token}` } : {},
        }),
      ],
    });
  const signIn = async (address: Address, sign: (message: string) => Promise<Hex>) => {
    const { message } = await api().auth.challenge.mutate({ address });
    const session = await api().auth.verify.mutate({ message, signature: await sign(message) });
    const me = await api(session.token).account.get.query();
    if (me.address !== address) throw new Error('session is for another address');
    return session;
  };

  try {
    // 1. counterfactual passkey account
    const key = toSoftWebAuthnKey(newSoftPasskey(), () => env.rip7212 && !env.forceFallback);
    const account = await createPasskeyAccount(publicClient, key);
    if (await account.isDeployed()) throw new Error('expected a fresh, undeployed account');
    await signIn(account.address, (message) => account.signMessage({ message }));
    log(`counterfactual passkey account ${account.address} signed in (ERC-6492)`);

    // 2. deploy it (first UserOp), then sign in again
    await env.mint(account.address, parseUnits('10', 6));
    await sendCalls(publicClient, bundler, account, [
      {
        to: env.usdc,
        data: encodeFunctionData({
          abi: erc20Abi,
          functionName: 'transfer',
          args: [env.relayer.account.address, parseUnits('1', 6)],
        }),
      },
    ]);
    if (!(await account.isDeployed())) throw new Error('account did not deploy');
    await signIn(account.address, (message) => account.signMessage({ message }));
    log('deployed passkey account signed in (ERC-1271)');

    // 3. Google/Apple signer (stand-in key) installed by the passkey, then signs in for the same account
    const signer = privateKeyToAccount(generatePrivateKey());
    const ecdsa = await toZeltoEcdsaValidator(publicClient, signer);
    await sendCalls(publicClient, bundler, account, [
      installValidatorCall(account.address, INFRA.ECDSA_VALIDATOR, await ecdsa.getEnableData()),
    ]);
    const viaSigner = await createEcdsaSignerAccount(publicClient, signer, account.address);
    await signIn(account.address, (message) => viaSigner.signMessage({ message }));
    log('second signer signed in for the same account');

    // 4. a stranger cannot sign in as the account
    const stranger = privateKeyToAccount(generatePrivateKey());
    const rejected = await signIn(account.address, (message) => stranger.signMessage({ message })).then(
      () => false,
      (e: Error) => e.message === 'invalid signature',
    );
    if (!rejected) throw new Error('a stranger signed in as the account');
    log('stranger rejected');
    log('M4 auth e2e passed');
  } finally {
    await db.close();
    env.close();
  }
}

await main().catch((e) => {
  console.error('[m4-auth] FAILED:', e instanceof Error ? e.message : e);
  process.exit(1);
});
