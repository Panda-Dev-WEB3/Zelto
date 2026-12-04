import type { Address, Chain, Hex, PublicClient, Transport } from 'viem';

/** One raw log, as the chain returns it. */
export type RawLog = {
  address: Address;
  topics: [Hex, ...Hex[]] | [];
  data: Hex;
  blockNumber: bigint;
  blockHash: Hex;
  transactionHash: Hex;
  logIndex: number;
};

/** What the indexer needs from a chain. The viem implementation is below; tests use an in-memory one. */
export interface LogSource {
  head(): Promise<bigint>;
  /** Highest block the chain reports as final (the `finalized` tag). */
  finalized(): Promise<bigint>;
  logs(addresses: Address[], fromBlock: bigint, toBlock: bigint): Promise<RawLog[]>;
  blockTime(blockNumber: bigint): Promise<Date>;
}

export function viemSource(client: PublicClient<Transport, Chain>): LogSource {
  return {
    head: () => client.getBlockNumber({ cacheTime: 0 }),
    finalized: async () => (await client.getBlock({ blockTag: 'finalized' })).number,
    logs: async (address, fromBlock, toBlock) => {
      const logs = await client.getLogs({ address, fromBlock, toBlock });
      return logs.map((l) => ({
        address: l.address,
        topics: l.topics,
        data: l.data,
        blockNumber: l.blockNumber,
        blockHash: l.blockHash,
        transactionHash: l.transactionHash,
        logIndex: l.logIndex,
      }));
    },
    blockTime: async (blockNumber) =>
      new Date(Number((await client.getBlock({ blockNumber })).timestamp) * 1000),
  };
}
