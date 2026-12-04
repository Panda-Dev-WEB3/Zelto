# M2 ReloadEscrow Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** `ReloadEscrow` from backend spec §3.2, with Foundry unit tests, invariant tests that hold for 10k runs, and 100% branch coverage enforced in CI.

**Architecture:** one non-upgradeable contract, `contracts/src/ReloadEscrow.sol`.
- `open` pulls `amount + fee` USDC from the caller (the user's Kernel account) and stores the order.
- `fill`, by the `FILLER_ROLE` before the deadline, pays `amount` to `settlement` and `fee` to `feeRecipient`.
- `refund`, by anyone at or after the deadline, returns `amount + fee` to the account.
- Caps, fee and timeout change only through a 48 h propose → execute delay built into the contract.
- `pause` blocks `open` only.

**Tech Stack:** Solidity 0.8.28 (cancun), Foundry 1.8.1, OpenZeppelin 5.7.0 (vendored): AccessControl, Pausable, ReentrancyGuard, SafeERC20, Math.

## Global Constraints

- Spec §3.2 interface kept as written: events `ReloadOpened`, `ReloadFilled`, `ReloadRefunded`; `open`, `fill`, `refund`, `caps()`.
- "No admin function can change where an open order's funds go": `settlement` and `feeRecipient` are immutable; refunds always go to the order's account.
- `pause()` stops `open` only.
- Invariants: an order is filled XOR refunded XOR open; the escrow's USDC balance equals the sum of open orders; each account's daily total stays at or under `perAccountDay`.
- Done when: 100% branch coverage; invariants hold for 10k runs.
- The repo is public; nothing private in tests or scripts.

## Decisions (approved by the user 2026-12-04)

1. **Fee in the contract:** `fee = ceil(amount × feeBps / 10_000)`, default 150 bps (1.5%), with a hard ceiling `MAX_FEE_BPS = 1000`. Tier discounts come later (M3), with a redeploy if needed before mainnet.
2. **The 48 h delay is built in:** `proposeConfig` (admin) → `executeConfig` (anyone, after `CONFIG_DELAY = 48 hours`) or `cancelConfig` (admin). The initial config is set in the constructor.
3. **Caps:** `minReload`, `perReload`, `perAccountDay`, `globalDay`, `timeout`, `feeBps`.
   - Validation: `0 < minReload ≤ perReload ≤ perAccountDay ≤ globalDay`, `5 min ≤ timeout ≤ 1 day`, `feeBps ≤ 1000`.
   - Days are UTC (`block.timestamp / 1 days`). Totals count `amount`, not fee.
4. **Refunds give back the day's allowance** of the order's own day bucket (account and global).
5. **`settlement` and `feeRecipient` are fixed at deploy.**
6. **`orderRef` is single-use per account** and must be non-zero. It is stored on the order, so the event is unchanged.

Roles:
- `DEFAULT_ADMIN_ROLE` (multisig): propose and cancel config, grant and revoke roles, unpause.
- `PAUSER_ROLE`: pause.
- `FILLER_ROLE`: fill.

## Contract surface

```solidity
interface IReloadEscrow {
  event ReloadOpened(uint256 indexed id, address indexed account, bytes32 indexed cardRef, uint256 amount, uint256 fee, uint64 deadline);
  event ReloadFilled(uint256 indexed id, bytes32 providerRefHash);
  event ReloadRefunded(uint256 indexed id);
  function open(bytes32 cardRef, uint256 amount, bytes32 orderRef) external returns (uint256 id);
  function fill(uint256 id, bytes32 providerRefHash) external;
  function refund(uint256 id) external;
  function caps() external view returns (uint256 perReload, uint256 perAccountDay, uint256 globalDay, uint64 timeout);
}
```
On top of `IReloadEscrow`:
- **Views:**
  - `config()` and `pendingConfig()` return `(Config, eta)`.
  - `orders(id)` returns `Order`.
  - `quoteFee(amount)`.
  - `accountDayTotal(account, day)`, `globalDayTotal(day)`, `orderRefUsed(account, ref)`.
  - `openTotal()` and `nextId()`. Ids start at 1.
- **Admin:** `proposeConfig(Config)`, `executeConfig()`, `cancelConfig()`, `pause()`, `unpause()`.
- **Errors:** `ZeroAddress`, `InvalidConfig`, `ZeroRef`, `AmountOutOfRange(amount, min, max)`, `AccountDayCapExceeded`, `GlobalDayCapExceeded`, `OrderRefUsed`, `NotOpen(id)`, `DeadlinePassed(id)`, `DeadlineNotReached(id)`, `NoPendingConfig`, `ConfigDelayNotElapsed(eta)`.

## Tasks

### Task 1: contract and unit tests (TDD)
**Files:** create `contracts/src/ReloadEscrow.sol`, `contracts/test/ReloadEscrow.t.sol`.
- [ ] Write the unit tests first, one per behaviour and revert branch:
  - **Constructor:** zero addresses; an invalid config, one case per validation clause.
  - **open:** happy path with event and pull; fee rounding up; amount below the minimum and above the per-reload cap; account day cap; global day cap; day rollover resetting both caps; orderRef reuse; zero `cardRef` and zero `orderRef`; paused; a missing allowance reverting.
  - **fill:** happy path paying settlement and fee recipient; not a filler; unknown id; already filled; already refunded; at or after the deadline; zero providerRef; works while paused.
  - **refund:** happy path with the full return to the account; refund triggered by a stranger still pays the account; before the deadline; at the deadline exactly; after a fill; twice; the allowance given back so that re-open works the same day; works while paused.
  - **Config:** propose (non-admin or invalid config reverts); execute before the delay, without a pending config, and after the delay; cancel; open orders keep their deadline after a timeout change; new fee bps applies only to new orders.
  - **Pause:** non-pauser reverts; unpause by non-admin reverts.
  - **Views:** `caps()` and `quoteFee`.
- [ ] Run `forge test --match-contract ReloadEscrowTest`: it fails to compile.
- [ ] Implement the contract.
- [ ] Run `forge test`: all pass.
- [ ] Commit.

### Task 2: invariant suite
**Files:** create `contracts/test/invariant/ReloadEscrowHandler.sol`, `contracts/test/invariant/ReloadEscrow.invariant.t.sol`. Modify `foundry.toml`: `[invariant] runs = 256, depth = 64`, and `[profile.ci.invariant] runs = 10000`.
- [ ] The handler has bounded actions:
  - `open` by one of 5 funded actors, with a bounded amount and a fresh or reused orderRef;
  - `fill` and `refund` of a random known id;
  - `warp` of 0–3 days;
  - propose and execute of a random valid config;
  - `pause` and `unpause`.
- [ ] The handler keeps ghost state: the status of every id it saw end in a terminal state, the sum of filled amounts and fees, and the maximum `perAccountDay` / `globalDay` in effect on each day.
- [ ] Invariants:
  1. Exactly one of open, filled or refunded for every id below `nextId`; none at or above it; terminal states never change.
  2. `usdc.balanceOf(escrow) == openTotal ==` the sum over open orders of amount + fee.
  3. For each touched (account, day), `accountDayTotal ≤ ghostMaxPerAccountDay[day]`; for each day, `globalDayTotal ≤ ghostMaxGlobalDay[day]`.
  4. USDC is conserved: actors + escrow + settlement + feeRecipient == minted. Settlement == the sum of filled amounts, and feeRecipient == the sum of filled fees.
- [ ] Run `FOUNDRY_PROFILE=ci forge test --match-contract Invariant` and record the time.
- [ ] Commit.

### Task 3: coverage gate and CI
**Files:** create `scripts/coverage-gate.ts`; modify `.github/workflows/ci.yml`, `package.json` (`contracts:coverage`), `README.md`.
- [ ] `coverage-gate.ts` reads `contracts/lcov.info` (from `forge coverage --report lcov`). It fails unless `LH == LF` and `BRH == BRF` for every `src/` file outside `src/test-tokens/`.
- [ ] CI contracts job: run `forge test` with `FOUNDRY_PROFILE=ci` (10k invariant runs), then coverage, then the gate.
- [ ] Run everything locally, commit, push, watch CI.
