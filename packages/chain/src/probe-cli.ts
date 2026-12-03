// Usage: bun run probe:p256 [rpcUrl]   (defaults to the Robinhood testnet)
import { createPublicClient, http } from 'viem';
import { getChainId } from 'viem/actions';
import { ROBINHOOD_TESTNET_RPC } from './chains';
import { verifyInfra } from './infra';
import { probeRip7212 } from './p256';

const rpc = process.argv[2] ?? ROBINHOOD_TESTNET_RPC;
const client = createPublicClient({ transport: http(rpc) });
const chainId = await getChainId(client);
const p256 = await probeRip7212(client);
const infra = await verifyInfra(client);

console.log(JSON.stringify({ chainId, checkedAt: new Date().toISOString(), rip7212: p256, infra }, null, 2));
process.exit(p256.present ? 0 : 1);
