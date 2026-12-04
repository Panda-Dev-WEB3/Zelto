/**
 * izipay top-up pricing: a top-up invoice of A USD credits the card with A * 0.97 - 1.70 (3% fee + $1.70 network
 * fee). To land exactly X on the card, the filler requests the smallest A (in cents) with A * 0.97 - 1.70 >= X.
 * All arithmetic is in integer cents / USDC base units: no floats touch money.
 */
export const IZIPAY_FEE_BPS = 300n;
export const IZIPAY_NETWORK_FEE_CENTS = 170n;
export const IZIPAY_MIN_TOPUP_CENTS = 500n;
export const IZIPAY_MAX_TOPUP_CENTS = 1_000_000n;

/** Cents credited to the card for an invoice of `invoiceCents`. */
export const creditedCents = (invoiceCents: bigint) => {
  const afterFee = (invoiceCents * (10_000n - IZIPAY_FEE_BPS)) / 10_000n; // izipay rounds the fee in its favour
  return afterFee > IZIPAY_NETWORK_FEE_CENTS ? afterFee - IZIPAY_NETWORK_FEE_CENTS : 0n;
};

/** Smallest invoice (cents) that credits at least `creditCents`. */
export function invoiceCentsFor(creditCents: bigint): bigint {
  let a =
    ((creditCents + IZIPAY_NETWORK_FEE_CENTS) * 10_000n + (10_000n - IZIPAY_FEE_BPS) - 1n) /
    (10_000n - IZIPAY_FEE_BPS);
  while (creditedCents(a) < creditCents) a++;
  while (a > 0n && creditedCents(a - 1n) >= creditCents) a--;
  return a;
}

/** USDC base units (6 decimals) -> cents, refusing sub-cent amounts. */
export function usdcToCents(units: bigint): bigint {
  if (units % 10_000n !== 0n) throw new Error('amount has sub-cent precision');
  return units / 10_000n;
}

export const centsToUsdc = (cents: bigint) => cents * 10_000n;
export const centsToDecimal = (cents: bigint) =>
  `${cents / 100n}.${(cents % 100n).toString().padStart(2, '0')}`;
export const decimalToCents = (d: string): bigint => {
  const m = /^(\d+)(?:\.(\d{1,2})\d*)?$/.exec(d.trim());
  if (!m) throw new Error(`not a decimal amount: ${d}`);
  return BigInt(m[1] as string) * 100n + BigInt((m[2] ?? '').padEnd(2, '0'));
};
