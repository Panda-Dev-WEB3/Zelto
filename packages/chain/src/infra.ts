import type { Client } from 'viem';
import { getCode } from 'viem/actions';
import { INFRA, type InfraName } from './addresses';

export type InfraReport = Record<InfraName, boolean>;

/** eth_getCode on every infrastructure address. */
export async function verifyInfra(client: Client): Promise<InfraReport> {
  const names = Object.keys(INFRA) as InfraName[];
  const codes = await Promise.all(names.map((n) => getCode(client, { address: INFRA[n] })));
  return Object.fromEntries(names.map((n, i) => [n, !!codes[i] && codes[i] !== '0x'])) as InfraReport;
}

/** Throws with the missing names if any required contract is absent. */
export async function requireInfra(client: Client, required: InfraName[]): Promise<void> {
  const report = await verifyInfra(client);
  const missing = required.filter((n) => !report[n]);
  if (missing.length) throw new Error(`Missing on chain: ${missing.join(', ')}`);
}
