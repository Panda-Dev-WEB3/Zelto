/**
 * Runs the API. Env:
 *   JWT_SECRET        required, at least 32 bytes
 *   APP_DOMAIN        domain in sign-in messages (default localhost:5173)
 *   APP_URI           URI in sign-in messages (default http://localhost:5173)
 *   DATABASE_URL, ROBINHOOD_TESTNET_RPC_URL, PORT (default 8787)
 */
import { ROBINHOOD_TESTNET_RPC, robinhoodTestnet, withRpc } from '@zelto/chain';
import { connect } from '@zelto/db';
import { runMigrations } from '@zelto/db/migrate';
import { createPublicClient, http } from 'viem';
import { createApp } from './app';

const secret = process.env.JWT_SECRET ?? '';
if (new TextEncoder().encode(secret).length < 32) throw new Error('JWT_SECRET must be at least 32 bytes');
const rpc = process.env.ROBINHOOD_TESTNET_RPC_URL ?? ROBINHOOD_TESTNET_RPC;
const client = createPublicClient({ chain: withRpc(robinhoodTestnet, rpc), transport: http(rpc) });

await runMigrations();
const { db } = connect();
const app = createApp({
  db,
  // ERC-1271 for deployed accounts, ERC-6492 for counterfactual ones, ecrecover for plain keys.
  verify: ({ address, message, signature }) => client.verifyMessage({ address, message, signature }),
  jwtSecret: new TextEncoder().encode(secret),
  domain: process.env.APP_DOMAIN ?? 'localhost:5173',
  uri: process.env.APP_URI ?? 'http://localhost:5173',
  chainId: robinhoodTestnet.id,
});
const port = Number(process.env.PORT ?? 8787);
Bun.serve({ port, fetch: app.fetch });
console.log(`[api] http://localhost:${port}`);
