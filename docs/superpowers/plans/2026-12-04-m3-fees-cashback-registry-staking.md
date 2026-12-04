# M3 FeeSplitter, CashbackDistributor, NumberRegistry, ZELTStaking, BurnRouter Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** the fee and cashback contracts from backend spec §3.4–3.7. They're done when unit tests and fork tests (Robinhood testnet 46630) are green, with the same 100% line and branch coverage gate as M2.

**Architecture:** five non-upgradeable contracts in `contracts/src`, plus one swap adapter. USDC fees flow:

`ReloadEscrow.fill` → `FeeSplitter` → `distribute()` splits 80/10/5/5:
- `CashbackDistributor` gets 80%.
- The treasury gets 10%.
- `ZELTStaking` gets 5%, which `forwardPerkFunds()` sends on to the distributor.
- `BurnRouter` gets 5%, which `buyAndBurn` spends through `IZeltSwapAdapter`; the ZELT bought is burned.

$ZELT comes from a bonding-curve launchpad. Zelto deploys no token. Staking and the burn router get the token address set once.

**Tech Stack:** Solidity 0.8.28, Foundry 1.8.1, OpenZeppelin 5.7.0 (AccessControl, ReentrancyGuard, SafeERC20, MerkleProof).

## Global Constraints (approved by the user 2026-12-04)

- **Split:** 8000 / 1000 / 500 / 500 bps, immutable. Rounding dust goes to the cashback pool.
- **Distributor:**
  - Posting checks `total ≤ balance − reserved`.
  - 24 h challenge window. The multisig can veto, never edit.
  - Claims are permissionless and always pay the account. One claim per (epoch, account).
  - Leaf = `keccak256(bytes.concat(keccak256(abi.encode(epoch, account, amount))))`.
  - `expire` after 180 days returns the unclaimed amount to the pool.
- **Registry:**
  - Self-registration via `register(salt)`; no admin.
  - 7 pseudo-random digits (first one non-zero) plus a Luhn check digit.
  - Numbers can't be transferred.
- **Staking:**
  - The ZELT address is set once.
  - One position per account, with lock length between 30 days and 4 years.
  - `tierOf` counts only while the stake is locked.
  - Thresholds default to 1k / 10k / 100k ZELT (18 decimals), behind a 48 h propose → execute delay.
  - The 5% perk USDC goes only to the distributor.
  - Fee-on-transfer safe: the stake is the amount actually received.
- **BurnRouter:**
  - ZELT and the adapter are each set once.
  - A keeper calls `buyAndBurn(usdcIn, minOut)`. The ZELT actually received must be at least 98% of the pre-trade spot quote (2% impact cap, LP fee included).
  - Burn uses `burn()` if the token has it, otherwise sends to `0x…dEaD`.
  - It never buys on the bonding curve.
- **UniswapV2Adapter:** one USDC/ZELT V2-style pair with a configurable LP fee. A 2-hop path (via the native token) is added only if the graduated pool needs it.
- **Coverage:** 100% lines and branches on `src/` (excluding `test-tokens`). Mocks live in `test/mocks`.
- **Fork tests** run only when `FORK_TESTS=1` (CI sets it); otherwise they skip.

## Tasks

1. **FeeSplitter + NumberRegistry:** unit and fuzz tests first, then the contracts.
2. **CashbackDistributor:**
   - Unit tests: post, veto, re-post, claim, expire, every revert branch, and a malicious root that sums to more than its total.
   - Invariants: `reserved ≤ balance`, `claimed ≤ total` for each epoch, and no double claim.
3. **ZELTStaking:**
   - Unit tests: token unset, stake, extend, withdraw, tier boundaries, config delay, fee-on-transfer token, perk forwarding.
   - Invariant: sum of positions = `totalStaked` = token balance.
4. **BurnRouter + UniswapV2Adapter:** unit tests with a mock constant-product pair and mock tokens, with and without `burn()`, plus a malicious adapter returning less than its quote. Covers the impact cap, set-once rules, keeper-only calls and approval reset.
5. **Fork test** (`test/fork/FeeFlow.fork.t.sol`) on 46630 using the deployed tUSDC `0x146057d39A96c25fAEc6476c9057e2846b03bE84`:
   1. escrow open → fill
   2. splitter distribute
   3. distributor post → warp → claim
   4. staking forward
   5. registry register and lookup
   6. burn router buy and burn through a fork-deployed pair
6. **CI:** the contracts job runs with `FORK_TESTS=1`, the coverage gate stays as it is, and the README is updated. Commit and push.
