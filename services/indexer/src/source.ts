import { type Address, type Chain, type Hex, numberToHex, type PublicClient, type Transport } from 'viem';

/** One raw log, as the chain returns it. `blockTime` is set when the RPC includes `blockTimestamp` in logs. */
export type RawLog = {
  address: Address;
  topics: [Hex, ...Hex[]] | [];
  data: Hex;
  blockNumber: bigint;
  blockHash: Hex;
  transactionHash: Hex;
  logIndex: number;
  blockTime?: Date;
};

/** What the indexer needs from a chain. The viem implementation is below; tests use an in-memory one. */
export interface LogSource {
  /**
   * The chain head and the logs of `addresses` from `fromBlock` to `toBlock` (or to the latest block when
   * omitted), in one round trip. With `toBlock` omitted the logs must cover at least up to `head`.
   */
  poll(addresses: Address[], fromBlock: bigint, toBlock?: bigint): Promise<{ head: bigint; logs: RawLog[] }>;
  /** Highest block the chain reports as final (the `finalized` tag). */
  finalized(): Promise<bigint>;
  /** Fallback for RPCs that do not put `blockTimestamp` in logs. */
  blockTime(blockNumber: bigint): Promise<Date>;
}

type RpcLog = {
  address: Address;
  topics: [Hex, ...Hex[]] | [];
  data: Hex;
  blockNumber: Hex;
  blockHash: Hex;
  transactionHash: Hex;
  logIndex: Hex;
  blockTimestamp?: Hex;
};

/**
 * Create `client` with `http(url, { batch: true })`: then the head and the logs of a poll go to the RPC as one
 * JSON-RPC batch (one round trip, one node), and with `latest` the logs are read no earlier than the head.
 */
export function viemSource(client: PublicClient<Transport, Chain>): LogSource {
  return {
    poll: async (address, fromBlock, toBlock) => {
      const [head, raw] = await Promise.all([
        client.getBlockNumber({ cacheTime: 0 }),
        client.request({
          method: 'eth_getLogs',
          params: [
            {
              address,
              fromBlock: numberToHex(fromBlock),
              toBlock: toBlock === undefined ? 'latest' : numberToHex(toBlock),
            },
          ],
        }) as Promise<RpcLog[]>,
      ]);
      const logs = raw.map((l) => ({
        address: l.address,
        topics: l.topics,
        data: l.data,
        blockNumber: BigInt(l.blockNumber),
        blockHash: l.blockHash,
        transactionHash: l.transactionHash,
        logIndex: Number(l.logIndex),
        ...(l.blockTimestamp ? { blockTime: new Date(Number(BigInt(l.blockTimestamp)) * 1000) } : {}),
      }));
      return { head, logs };
    },
    finalized: async () => (await client.getBlock({ blockTag: 'finalized' })).number,
    blockTime: async (blockNumber) =>
      new Date(Number((await client.getBlock({ blockNumber })).timestamp) * 1000),
  };
}
