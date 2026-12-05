/**
 * Zelto numbers (pay-a-user): 8 digits, the last one a Luhn check digit over the first seven, exactly as
 * NumberRegistry.isValid. The browser resolves a number on chain itself before signing a payment.
 */
import { type Address, createPublicClient, http, parseAbi } from 'viem';

/** Luhn (mod 10) check digit for a 7-digit payload (NumberRegistry.luhnCheckDigit). */
export function luhnCheckDigit(payload: number): number {
  let sum = 0;
  let double = true; // the digit next to the check digit is doubled
  let p = payload;
  while (p !== 0) {
    let d = p % 10;
    if (double) {
      d *= 2;
      if (d > 9) d -= 9;
    }
    sum += d;
    double = !double;
    p = Math.floor(p / 10);
  }
  return (10 - (sum % 10)) % 10;
}

/** Digits only ("1234 5678" and "1234-5678" are accepted as input). */
export const normalizeNumber = (input: string): string => input.replace(/[\s-]/g, '');

export function isValidNumber(input: string): boolean {
  const s = normalizeNumber(input);
  if (!/^[1-9]\d{7}$/.test(s)) return false;
  const n = Number(s);
  return luhnCheckDigit(Math.floor(n / 10)) === n % 10;
}

/** "12345678" -> "1234 5678". */
export const formatNumber = (n: string | number): string => {
  const s = normalizeNumber(String(n));
  return s.length === 8 ? `${s.slice(0, 4)} ${s.slice(4)}` : s;
};

const registryAbi = parseAbi(['function resolve(uint32 number) view returns (address account)']);

/** The account behind `number`, read from the chain RPC (not the Zelto API); null if malformed or unassigned. */
export async function resolveNumber(
  rpcUrl: string,
  registry: Address,
  number: string,
): Promise<Address | null> {
  if (!isValidNumber(number)) return null;
  const client = createPublicClient({ transport: http(rpcUrl) });
  try {
    return await client.readContract({
      address: registry,
      abi: registryAbi,
      functionName: 'resolve',
      args: [Number(normalizeNumber(number))],
    });
  } catch (e) {
    const m = e instanceof Error ? e.message : String(e);
    if (/revert|UnknownNumber|InvalidNumber/i.test(m)) return null;
    throw e;
  }
}
