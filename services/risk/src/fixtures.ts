/** Shared test fixtures for the risk workspace. */
import type { Fetch } from '@zelto/risk';
import { getAddress } from 'viem';

export const LISTED = `0x${'ab'.repeat(20)}`;
export const CLEAN = `0x${'cd'.repeat(20)}`;
export const ALICE = getAddress(`0x${'a1'.repeat(20)}`);
export const sdn = (addrs: string[]) =>
  `<?xml version="1.0"?><sdnList><sdnEntry><uid>1</uid><lastName>TEST ENTITY</lastName><idList>${addrs
    .map(
      (a, i) =>
        `<id><uid>${i}</uid><idType>Digital Currency Address - ETH</idType><idNumber>${a}</idNumber></id>`,
    )
    .join('')}</idList></sdnEntry></sdnList>`;
export const serve =
  (body: string, status = 200): Fetch =>
  async () =>
    new Response(body, { status });
