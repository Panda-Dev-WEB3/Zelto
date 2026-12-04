/**
 * Runs the indexer. Env: DATABASE_URL, INDEXER_CHAIN_ID (default 46630), ROBINHOOD_TESTNET_RPC_URL (optional).
 * Applies migrations first.
 */
import { deploymentFor, ROBINHOOD_TESTNET_RPC, robinhoodTestnet, withRpc } from '@zelto/chain';
import { connect } from '@zelto/db';
import { runMigrations } from '@zelto/db/migrate';
import { createPublicClient, http } from 'viem';
import { Indexer } from './indexer';
import { viemSource } from './source';

const chainId = Number(process.env.INDEXER_CHAIN_ID ?? 46630);
if (chainId !== robinhoodTestnet.id) throw new Error(`no RPC configured for chain ${chainId}`);
const rpc = process.env.ROBINHOOD_TESTNET_RPC_URL ?? ROBINHOOD_TESTNET_RPC;

await runMigrations();
const { db } = connect();
// batch: head and logs of a poll go out as one JSON-RPC batch (one round trip, one node).
const client = createPublicClient({
  chain: withRpc(robinhoodTestnet, rpc),
  transport: http(rpc, { batch: true }),
});
const indexer = new Indexer(db, viemSource(client), deploymentFor(chainId));
console.log(`[indexer] chain ${chainId} from block ${deploymentFor(chainId).startBlock}`);
indexer.run(250, (r) => {
  if (r?.inserted || r?.reorgFrom !== undefined)
    console.log(
      '[indexer]',
      JSON.stringify(r, (_, v) => (typeof v === 'bigint' ? v.toString() : v)),
    );
});
