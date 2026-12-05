/**
 * Runs the API. Env:
 *   JWT_SECRET            required, at least 32 bytes
 *   APP_DOMAIN, APP_URI   domain and URI in wallet sign-in messages (default localhost:5173 / http://localhost:5173)
 *   DATABASE_URL, ROBINHOOD_TESTNET_RPC_URL, HOST (default 127.0.0.1), PORT (default 8787)
 *   IZIPAY_WEBHOOK_SECRET enables POST /webhooks/izipay
 *
 * Web app (M8a), enabled when IZIPAY_BASE_URL is set:
 *   IZIPAY_BASE_URL, IZIPAY_API_KEY, IZIPAY_API_SECRET   card supplier (IZIPAY_SANDBOX=1 for the mock / sandbox)
 *   ZELTO_TESTNET_RELAYER_KEY   pays gas for the self-bundler (never printed)
 *   ZELTO_DEPLOYMENT            deployment JSON (default: the recorded 46630 deployment)
 *   WEBAUTHN_RP_ID              passkey relying party (default localhost)
 *   WEBAUTHN_ORIGINS            comma-separated exact origins (default http://localhost:4178)
 *   CARD_EMAIL_DOMAIN           cardholder relay addresses are <account id>@<domain> (default cards.zelto.test)
 *   ZELTO_TESTNET               1 enables the test-USDC faucet (default 1: only testnet is wired today)
 *   KEEPER_SESSION_SECRET       0x-hex, >= 32 bytes, same as the keeper's: enables auto-reload settings (M8b)
 */
import { SelfBundler } from '@zelto/account';
import { IzipayClient } from '@zelto/cards';
import {
  deploymentFor,
  probeRip7212,
  ROBINHOOD_TESTNET_RPC,
  robinhoodTestnet,
  withRpc,
  type ZeltoDeployment,
} from '@zelto/chain';
import { connect } from '@zelto/db';
import { runMigrations } from '@zelto/db/migrate';
import { sandboxPayer } from '@zelto/filler';
import { createPublicClient, createWalletClient, type Hex, hexToBytes, http } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { createApp } from './app';
import type { ApiServices } from './trpc';

const env = process.env;
const secret = env.JWT_SECRET ?? '';
if (new TextEncoder().encode(secret).length < 32) throw new Error('JWT_SECRET must be at least 32 bytes');
const rpc = env.ROBINHOOD_TESTNET_RPC_URL ?? ROBINHOOD_TESTNET_RPC;
const chain = withRpc(robinhoodTestnet, rpc);
const client = createPublicClient({ chain, transport: http(rpc) });

async function webServices(): Promise<ApiServices | undefined> {
  if (!env.IZIPAY_BASE_URL) return undefined;
  const sandbox = env.IZIPAY_SANDBOX === '1';
  // Only the sandbox payer exists today; the live TRON payer lands with the izipay live key.
  if (!sandbox) throw new Error('IZIPAY_SANDBOX=1 is required until the live invoice payer is wired');
  const key = env.ZELTO_TESTNET_RELAYER_KEY;
  if (!key?.startsWith('0x')) throw new Error('ZELTO_TESTNET_RELAYER_KEY is required for the web app');
  const relayer = createWalletClient({
    chain,
    transport: http(rpc),
    account: privateKeyToAccount(key as Hex),
  });
  const deployment: ZeltoDeployment = env.ZELTO_DEPLOYMENT
    ? ((await Bun.file(env.ZELTO_DEPLOYMENT).json()) as ZeltoDeployment)
    : deploymentFor(robinhoodTestnet.id);
  if (deployment.chainId !== (await client.getChainId()))
    throw new Error('deployment chain does not match the RPC');
  const izipay = new IzipayClient({
    baseUrl: env.IZIPAY_BASE_URL,
    apiKey: env.IZIPAY_API_KEY ?? '',
    apiSecret: env.IZIPAY_API_SECRET ?? '',
    sandbox,
  });
  return {
    publicClient: client,
    bundler: new SelfBundler(client, relayer),
    deployment,
    usePrecompiled: (await probeRip7212(client)).present,
    webauthn: {
      rpId: env.WEBAUTHN_RP_ID ?? 'localhost',
      origins: (env.WEBAUTHN_ORIGINS ?? 'http://localhost:4178').split(',').map((o) => o.trim()),
    },
    izipay,
    payer: sandboxPayer(izipay),
    cardEmailDomain: env.CARD_EMAIL_DOMAIN ?? 'cards.zelto.test',
    testnet: (env.ZELTO_TESTNET ?? '1') === '1',
    keeperSecret: keeperSecret(),
  };
}

function keeperSecret(): Uint8Array | undefined {
  const v = env.KEEPER_SESSION_SECRET;
  if (!v) return undefined;
  if (!/^0x([0-9a-fA-F]{2}){32,}$/.test(v))
    throw new Error('KEEPER_SESSION_SECRET must be 0x-hex of at least 32 bytes');
  return hexToBytes(v as Hex);
}

await runMigrations();
const { db } = connect();
const services = await webServices();
const app = createApp(
  {
    db,
    // ERC-1271 for deployed accounts, ERC-6492 for counterfactual ones, ecrecover for plain keys.
    verify: ({ address, message, signature }) => client.verifyMessage({ address, message, signature }),
    jwtSecret: new TextEncoder().encode(secret),
    domain: env.APP_DOMAIN ?? 'localhost:5173',
    uri: env.APP_URI ?? 'http://localhost:5173',
    chainId: robinhoodTestnet.id,
  },
  { izipayWebhookSecret: env.IZIPAY_WEBHOOK_SECRET, services },
);
const port = Number(env.PORT ?? 8787);
Bun.serve({ hostname: env.HOST ?? '127.0.0.1', port, fetch: app.fetch });
console.log(`[api] http://127.0.0.1:${port}${services ? ' (web app enabled)' : ''}`);
