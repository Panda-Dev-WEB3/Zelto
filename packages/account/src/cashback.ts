/**
 * Cashback claims (backend spec §3.5): CashbackDistributor.claim(epoch, account, amount, proof) for each unclaimed
 * epoch, batched into the account's next UserOp. Anyone may submit a claim; the USDC always goes to `account`.
 */
import { type Address, encodeFunctionData, type Hex, parseAbi } from 'viem';
import type { Call } from './bundler';

export const cashbackDistributorAbi = parseAbi([
  'function claim(uint256 epoch, address account, uint256 amount, bytes32[] proof)',
  'function hasClaimed(uint256 epoch, address account) view returns (bool)',
  'function available() view returns (uint256)',
  'error NotClaimable(uint256 epoch)',
  'error AlreadyClaimed(uint256 epoch, address account)',
  'error InvalidProof()',
  'error ExceedsEpochTotal(uint256 epoch)',
]);

export type CashbackClaim = { epoch: bigint; amount: bigint; proof: readonly Hex[] };

export function claimCashbackCalls(
  distributor: Address,
  account: Address,
  claims: readonly CashbackClaim[],
): Call[] {
  return claims.map((c) => ({
    to: distributor,
    data: encodeFunctionData({
      abi: cashbackDistributorAbi,
      functionName: 'claim',
      args: [c.epoch, account, c.amount, c.proof],
    }),
  }));
}
