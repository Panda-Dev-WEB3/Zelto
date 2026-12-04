import { ZELTO_EVENTS, type ZeltoContract, type ZeltoDeployment } from '@zelto/chain';
import { type Abi, type Address, decodeEventLog, getAddress } from 'viem';
import type { RawLog } from './source';

/** A decoded log in storage form: args are JSON-safe (bigints as decimal strings, addresses checksummed). */
export type LogRow = {
  chainId: number;
  blockNumber: bigint;
  blockHash: string;
  blockTime: Date;
  txHash: string;
  logIndex: number;
  address: string;
  contract: ZeltoContract;
  event: string;
  args: Record<string, unknown>;
};

const toJson = (v: unknown): unknown => {
  if (typeof v === 'bigint') return v.toString();
  if (Array.isArray(v)) return v.map(toJson);
  if (v && typeof v === 'object')
    return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, toJson(x)]));
  return v;
};

/** Maps contract addresses of a deployment to the contract name used for decoding. */
export function contractsOf(d: ZeltoDeployment): Map<string, ZeltoContract> {
  const m = new Map<string, ZeltoContract>();
  for (const name of Object.keys(ZELTO_EVENTS) as ZeltoContract[]) m.set(getAddress(d[name]), name);
  return m;
}

export function decodeLog(
  chainId: number,
  contracts: Map<string, ZeltoContract>,
  log: RawLog,
  blockTime: Date,
): LogRow | null {
  const contract = contracts.get(getAddress(log.address));
  if (!contract) return null;
  let decoded: { eventName: string; args: unknown };
  try {
    decoded = decodeEventLog({ abi: ZELTO_EVENTS[contract] as Abi, topics: log.topics, data: log.data });
  } catch {
    return null; // not one of ours (cannot happen for our own contracts; scripts/check-abis.ts guards drift)
  }
  return {
    chainId,
    blockNumber: log.blockNumber,
    blockHash: log.blockHash,
    blockTime,
    txHash: log.transactionHash,
    logIndex: log.logIndex,
    address: getAddress(log.address as Address),
    contract,
    event: decoded.eventName,
    args: toJson(decoded.args) as Record<string, unknown>,
  };
}
