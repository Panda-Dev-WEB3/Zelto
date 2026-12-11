/**
 * Runs the API. Env:
 *   JWT_SECRET            required, at least 32 bytes
 *   APP_DOMAIN, APP_URI   domain and URI in wallet sign-in messages (default localhost:5173 / http://localhost:5173)
 *   DATABASE_URL, ROBINHOOD_TESTNET_RPC_URL, HOST (default 127.0.0.1), PORT (default 8787)
 *   IZIPAY_WEBHOOK_SECRET enables POST /webhooks/izipay
 *
 * Web app (M8a), enabled when IZIPAY_BASE_URL is set:
 *   IZIPAY_BASE_URL, IZIPAY_API_KEY, IZIPAY_API_SECRET   card supplier (IZIPAY_SANDBOX=1 for the mock / sandbox)
 *   API_BUNDLER_KEY             pays gas for user operations (never printed); falls back to ZELTO_TESTNET_RELAYER_KEY.
 *                               Hosted, it is its own key so its nonces never collide with the worker's relayer.
 *   ZELTO_DEPLOYMENT            deployment JSON (default: the recorded 46630 deployment)
 *   WEBAUTHN_RP_ID              passkey relying party (default localhost)
 *   WEBAUTHN_ORIGINS            comma-separated exact origins (default http://localhost:4178)
 *   CARD_EMAIL_DOMAIN           cardholder relay addresses are <account id>@<domain> (default cards.zelto.test)
 *   ZELTO_TESTNET               1 enables the test-USDC faucet (default 1: only testnet is wired today)
 *   KEEPER_SESSION_SECRET       0x-hex, >= 32 bytes, same as the keeper's: enables auto-reload settings (M8b)
 *
 * Production (M8c):
 *   WEB_ROOT          the built site (apps/web/site): served from this process with per-page CSP
 *   PUBLIC_RPC_URL    chain RPC the browser connects to (CSP connect-src; default the Robinhood testnet RPC)
 *   RELAYER_MIN_ETH   below this relayer balance new operations are refused as "testnet busy" (default 0.002)
 *
 * Risk (M9a):
 *   TRUST_PROXY=1            read the client IP from nginx's X-Real-IP (compose sets it; the port is 127.0.0.1-only)
 *   RISK_GEO_DB              DB-IP Country Lite MMDB (bun run risk:geo-update; the image has it); required with
 *                            TRUST_PROXY=1, optional otherwise (no file: every IP is allowed)
 *   RISK_BLOCKED_COUNTRIES   default CU,IR,KP,SY,RU,BY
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
import { openGeo, parseBlocked } from '@zelto/risk';
import {
  createPublicClient,
  createWalletClient,
  type Hex,
  hexToBytes,
  http,
  nonceManager,
  parseEther,
} from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { createApp } from './app';
import type { RiskServices } from './risk';
import { createStaticSite } from './static';
import type { ApiServices } from './trpc';

const env = process.env;
const secret = env.JWT_SECRET ?? '';
if (new TextEncoder().encode(secret).length < 32) throw new Error('JWT_SECRET must be at least 32 bytes');
const rpc = env.ROBINHOOD_TESTNET_RPC_URL ?? ROBINHOOD_TESTNET_RPC;
const chain = withRpc(robinhoodTestnet, rpc);
const client = createPublicClient({ chain, transport: http(rpc) });
const trustProxy = env.TRUST_PROXY === '1';
const blocked = parseBlocked(env.RISK_BLOCKED_COUNTRIES); // throws at startup on an empty or malformed list

/** Region check: DB-IP Country Lite at RISK_GEO_DB; its month is logged so a stale database is visible. */
async function riskServices(): Promise<RiskServices | undefined> {
  const path = env.RISK_GEO_DB;
  if (!path || !(await Bun.file(path).exists())) {
    if (trustProxy) throw new Error('TRUST_PROXY=1 needs RISK_GEO_DB (run bun run risk:geo-update)');
    return undefined;
  }
  const geo = await openGeo(path);
  const ageDays = (Date.now() - geo.builtAt.getTime()) / 86_400_000;
  console.log(
    `[api] IP geolocation by DB-IP: Country Lite ${geo.builtAt.toISOString().slice(0, 7)}${ageDays > 62 ? ' (over two months old: redeploy to refresh)' : ''}`,
  );
  return { country: geo.country, blocked };
}

async function webServices(): Promise<ApiServices | undefined> {
  if (!env.IZIPAY_BASE_URL) return undefined;
  const sandbox = env.IZIPAY_SANDBOX === '1';
  // Only the sandbox payer exists today; the live TRON payer lands with the izipay live key.
  if (!sandbox) throw new Error('IZIPAY_SANDBOX=1 is required until the live invoice payer is wired');
  const key = env.API_BUNDLER_KEY || env.ZELTO_TESTNET_RELAYER_KEY;
  if (!key?.startsWith('0x'))
    throw new Error('API_BUNDLER_KEY (or ZELTO_TESTNET_RELAYER_KEY) is required for the web app');
  const relayer = createWalletClient({
    chain,
    transport: http(rpc),
    // Concurrent requests send from this one key: the nonce manager hands out nonces in order.
    account: privateKeyToAccount(key as Hex, { nonceManager }),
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
    relayerFloor: {
      address: relayer.account.address,
      minWei: parseEther(env.RELAYER_MIN_ETH ?? '0.002'),
    },
    risk: await riskServices(),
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
const publicRpc = new URL(env.PUBLIC_RPC_URL ?? ROBINHOOD_TESTNET_RPC).origin;
const site = env.WEB_ROOT ? await createStaticSite(env.WEB_ROOT, [publicRpc]) : undefined;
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
  { izipayWebhookSecret: env.IZIPAY_WEBHOOK_SECRET, services, site, connect: [publicRpc], trustProxy },
);
const port = Number(env.PORT ?? 8787);
Bun.serve({ hostname: env.HOST ?? '127.0.0.1', port, fetch: app.fetch });
console.log(
  `[api] http://${env.HOST ?? '127.0.0.1'}:${port}${services ? ' (web app enabled)' : ''}${site ? ` (site from ${env.WEB_ROOT})` : ''}`,
);
