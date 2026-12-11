# ZELTO NEOBANK · Backend

Build spec for Zelto: a reloadable virtual card on Elysium (chain 99901) with a USDC balance in a passkey smart account and weekly USDC cashback. This document is for the dev team. Everything is sized so that one milestone fits one Claude Code session with green tests.

**Status:** Building. **Blocking unknown:** the card supplier's API surface (§2). No card code ships before it is answered.

---

## 1. Architecture at a glance

```
 user (passkey) ──> Zelto web/app ──> API (Hono + tRPC)
        │                                   │
        │ UserOps (sponsored)               ├── card-adapter ──> card supplier API
        ▼                                   ├── filler (reload orders)
  Elysium 99901                             ├── autoreload keeper
  ├─ Kernel v3 account (WebAuthn)           ├── cashback engine (weekly)
  ├─ ReloadEscrow  ───── events ──────────> ├── indexer (viem, Postgres)
  ├─ AutoReloadPolicy (session key)         ├── risk (screening, velocity)
  ├─ FeeSplitter 80/10/5/5                  └── statements, notifier, status
  ├─ CashbackDistributor (Merkle, weekly)
  ├─ NumberRegistry (short account numbers)
  └─ ZELT + ZELTStaking (tier perks)
```

**Stack:** Bun · Hono · tRPC v11 · Drizzle · Postgres · Redis + BullMQ · viem. Contracts in Foundry/Solidity 0.8.28, non-upgradeable except `ReloadEscrow` caps (set by multisig behind a 48 h timelock).

**Elysium specifics used:**
- Chain 99901. **Testnet: Robinhood Chain testnet (46630, RPC `https://rpc.testnet.chain.robinhood.com`), not Elysium testnet 99801, which is too unreliable to build on.** RIP-7212 answered a valid P-256 vector on 46630 on 3 Dec 2026; on 99901 it is still unchecked. Gas in HYPE on Elysium (ETH on the Robinhood testnet). About 100 ms blocks, receipt about 300 ms. A batch posts to HyperEVM about every 15 min.
- Pending-transaction subscriptions do not deliver. The indexer polls `eth_getLogs` by block range, every 250 ms.
- The sequencer orders by priority fee with no private lanes. The filler sets a small priority fee on `fill`.
- Pimlico bundler (EntryPoint v0.6–v0.9) and paymaster (v0.6–v0.8), plus the Alchemy bundler and gas sponsorship, are listed for 99901. Use Pimlico as primary and Alchemy as fallback.
- Safe 1.3.0, Permit2 and the CREATE2 deployers are deployed on 99901 (Kinetiq contract address page).
- RIP-7212 (P-256 precompile) is expected on Elysium's ArbOS but has not been tested. M1 checks it with one `eth_call`. If it is absent, the WebAuthn validator falls back to a Solidity P-256 verifier, which costs about 300k gas more per signature (sponsored).
- No CCTP to 99901. Funding comes in via the Relay bridge, the canonical HyperEVM → Elysium bridge, or swaps on Elysium (KyberSwap aggregator, 0x Swap API).
- Canonical exit to HyperEVM is slow. Sources give about 24 h (Kinetiq, Chainstack) or a challenge period of about 5.5 days (QuickNode). The app offers Relay for fast exits and labels the canonical route with both figures until it has been measured.

## 2. Card supplier: what the adapter needs (verify item 0)

The supplier exists. Its API surface is not yet documented here. The adapter is written against this interface. Every method marked *required* must exist before launch:

| Method | Required | Purpose |
|---|---|---|
| `createCard(holderRef)` → `cardId` | yes | One reloadable virtual card per account |
| `reloadCard(cardId, amountUsd, idempotencyKey)` → `providerRef` | yes | Load value onto an existing card |
| `getCardBalance(cardId)` | yes | Drives auto-reload and the spend-based cashback fallback |
| `freezeCard / unfreezeCard(cardId)` | yes | One-tap freeze |
| `getCardSecrets(cardId)` or hosted display iframe | yes | Show PAN, expiry and CVV without Zelto storing them |
| `listTransactions(cardId, since)` or webhook | preferred | Spend-based cashback and statements |
| `provisionWallet(cardId, apple/google)` | preferred | Phone wallets |
| `refundUnused(cardId)` | preferred | Closing a card returns its balance to the user |
| Deposit asset and chain for settlement | yes | Where `ReloadEscrow` releases USDC (an Elysium address, or an operator float on another chain) |
| Fees, per-card limits, per-day limits, country list, MCC blocks | yes | Caps in the contract are set below these |

**Settlement model.** If the supplier takes USDC on Elysium, `ReloadEscrow` releases straight to the supplier's settlement address. If it only takes deposits on another chain, `ReloadEscrow` releases to an **operator float** address and a treasury job tops up the supplier balance in batches. The float is an operator risk, not a user risk, because the user's reload has already been filled. Its balance is published on the status page.

**Supplier: izipay (chosen 4 Dec 2026; integration from Spindle).** Business API `https://izipay.me/api/v1`, signed requests (HMAC, ±5 min, no signature reuse). How it maps to the table above:
- `createCard` = `POST /cards/issue` (needs a cardholder email; paid by a USDT invoice on BSC, about $10–20). `reloadCard` = `POST /cards/{id}/topup` ($5–10,000; paid by a USDT TRC20 invoice on TRON; card gets `amount × 0.97 − $1.70`). `getCardBalance` = `GET /cards/{id}`. `getCardSecrets` = `GET /cards/{id}?live=1`. `listTransactions` = `GET /cards/{id}/transactions` plus signed webhooks (`card.paid`, `card.issued`, `topup.completed`, `card.otp`).
- **Not available:** `freezeCard / unfreezeCard` (so "freeze" can only revoke auto-reload, not block spending), `provisionWallet`, `refundUnused`. **No public sandbox:** the ported Spindle mock (`services/izipay-mock`) is the sandbox.
- **Top-ups are not idempotent** (each POST creates a new top-up and invoice): the filler never retries one; an unknown outcome goes to review.
- Settlement is the operator-float model: the filler pays each TRON invoice from an operator hot wallet holding USDT, and the fill releases `amount + cost` in USDC on Elysium to the operator float. The TRON payer is built once a live API key and a funded float exist; until then the sandbox payer confirms invoices at the mock.
- **Open risks:** (1) a top-up paid but credited after the escrow deadline leaves the user refunded and credited: the filler only starts with at least `marginMs` (10 min) left and flags such cases for review; the 15-min timeout may need raising once izipay timings are measured. (2) The cardholder email conflicts with "no email required": use a Zelto relay address per user and forward 3-D Secure codes (`card.otp`) as push. (3) USDT/USDC rate risk sits with the operator float.

**Card secrets (PCI).** Zelto never stores the PAN or CVV. Use the supplier's hosted iframe if one exists. Otherwise the API fetches the secrets on demand and returns them encrypted to the device's public key (generated at passkey enrolment), with nothing written to disk or logs. The response carries `Cache-Control: no-store`.

## 3. Contracts

### 3.1 `ZeltoAccountFactory`
Kernel v3 account factory with a WebAuthn validator (passkey) as the sudo validator. Accounts are deployed with CREATE2, so the address is known before the first deposit. Recovery: a second passkey on another device, an optional Google/Apple signer (MetaMask Embedded Wallets key on the ZeroDev ECDSA validator, equal to the passkey; see `docs/superpowers/specs/2026-12-04-google-apple-second-signer-design.md`), plus an optional guardian Safe chosen by the user. Zelto holds no recovery power and never runs the login verifier for that signer.

### 3.2 `ReloadEscrow`
```solidity
interface IReloadEscrow {
  event ReloadOpened(uint256 indexed id, address indexed account, bytes32 indexed cardRef, uint256 amount, uint256 fee, uint64 deadline);
  event ReloadFilled(uint256 indexed id, bytes32 providerRefHash);
  event ReloadRefunded(uint256 indexed id);
  function open(bytes32 cardRef, uint256 amount, uint256 maxTotal, bytes32 orderRef) external returns (uint256 id); // pulls amount+cost+fee USDC from msg.sender; reverts TotalAboveMax if that exceeds maxTotal (the quoted total the account signed)
  function fill(uint256 id, bytes32 providerRefHash) external;  // FILLER role only, before deadline
  function refund(uint256 id) external;                          // anyone, after deadline, if not filled
  function caps() external view returns (uint256 perReload, uint256 perAccountDay, uint256 globalDay, uint64 timeout);
}
```
- `cardRef = keccak256(cardId, account, salt)`. The card ID itself never goes on chain.
- `open` pulls `amount + cost + fee`. `cost = ceil(amount × costBps) + costFlat` is the card supplier's charge, passed through (izipay: 310 bps + $1.77 covers its 3% + $1.70 and lands exactly `amount` on the card); `fee` is Zelto's margin. On `fill`: `amount + cost` goes to `settlement`, `fee` goes to `FeeSplitter`. On `refund`: `amount + cost + fee` goes back to the account.
- `timeout` defaults to 15 min. `pause()` (multisig) stops `open` only. `refund` and `fill` of existing orders keep working.
- No admin function can change where an open order's funds go.
- Invariants (Foundry invariant tests): an order is filled XOR refunded XOR open. Escrow USDC balance equals the sum of open orders. Each account's daily total stays at or under `perAccountDay`.

### 3.3 `AutoReloadPolicy`
A Kernel permission (ERC-7579 policy) installed on the user's account:
- The session key may call only `ReloadEscrow.open`, with `cardRef` equal to the user's registered card.
- Stored per account: `floor`, `target`, `dailyCap`, `maxPerReload`, and an expiry of at most 90 days (renewable).
- The keeper holds the session key. Even fully compromised, it can only move the user's USDC into their own card's reload escrow, within the caps.
- Built as `AutoReloadPolicy` + `SessionKeySigner` (one Kernel permission). The policy accepts only one plain call (no value, batch or delegatecall) to `open` on the registered escrow with the registered `cardRef`, `0 < amount <= maxTotal <= maxPerReload`, and the day's sum of `maxTotal` within `dailyCap`. Because the escrow never pulls more than `maxTotal`, the caps bound what leaves the account, costs and fees included, even if the escrow admin raises costs and fees. The keeper declares the UTC day in the policy's signature slot, and the policy returns a validity window of exactly that day (capped at expiry), so validation reads no clock and only account-keyed storage (ERC-7562: works with public bundlers). The permission cannot produce ERC-1271 signatures. Session keys are derived, not stored: HKDF(keeper secret, account, nonce). Turning on (install + `execute` access + escrow allowance) and revoking are one passkey-signed UserOp each.

### 3.4 `FeeSplitter`
Takes USDC fees and splits them by fixed basis points: 8000 to `CashbackDistributor`, 1000 to treasury multisig, 500 to `ZELTStaking` (funds tier perks such as fee rebates; never paid out pro rata as revenue), 500 to a burn router (buys $ZELT on its graduated DEX pool through a once-set swap adapter, capped at 2% price impact, and burns it; it never buys on the launchpad bonding curve, and holds the USDC until the pool exists). The split is immutable.

### 3.5 `CashbackDistributor`
- A weekly epoch. The publisher posts `(epoch, merkleRoot, total)`, and the root becomes claimable after a 24 h challenge window. During that window the multisig can veto a root but cannot edit it.
- `claim(epoch, account, amount, proof)` pays USDC to the account. Unclaimed amounts roll into the next epoch after 180 days.
- `total` must be at or under the distributor's balance at posting, so the pool can never be overdrawn.

### 3.6 `NumberRegistry`
Maps an 8-digit Zelto number to an account. The account registers itself (`register(salt)`, batched into its first deposit UserOp; no admin), gets 7 pseudo-random digits plus a Luhn check digit so mistyped numbers are rejected, and the number cannot be transferred. It is used for pay-a-user. Numbers contain no dot, so they cannot collide with `.ely` or `.hl` names.

### 3.7 `ZELT` and `ZELTStaking`
$ZELT is launched through a bonding-curve launchpad; Zelto deploys no token. `ZELTStaking` and the burn router are deployed before the launch and the multisig sets the ZELT address once (never changeable); until then staking is closed and their USDC shares accumulate. Staking records stake amount and lock end (30 days to 4 years); tiers count only while locked, with thresholds behind the same 48 h delay as escrow caps. `tierOf(account)` returns 0–3, which the cashback engine and reload caps read. Staking pays no fee share.

## 4. Services

| Service | Job | Notes |
|---|---|---|
| `api` | tRPC for the app, REST for webhooks | Hono on Bun. Auth = signed passkey challenge → session JWT (15 min) |
| `indexer` | Polls logs on 99901 every 250 ms and writes to Postgres | Reorg-safe: treats a block as final after its batch posts to HyperEVM, and re-reads the last 64 blocks |
| `card-adapter` | Wraps the supplier API (§2) | Idempotency keys equal the escrow order IDs, with retries and backoff |
| `filler` | Sees `ReloadOpened` → risk check → `reloadCard` → `fill` | Single writer per order (Redis lock). If the supplier errors, it does nothing and the order refunds itself at the deadline |
| `autoreload-keeper` | Every 60 s, reads card balances for accounts with the policy and opens reloads below the floor | Only for unfrozen cards, within caps. Logs every decision |
| `cashback-engine` | Weekly: eligible spend × rate(tier) → Merkle tree → publish | Scales pro rata if total exceeds the pool. Publishes the CSV of leaves |
| `risk` | Address screening on deposits and reload orders, velocity rules, geofence | App-side controls protect the BIN. Contracts stay permissionless |
| `statements` | Monthly PDF and CSV per account | Built from indexer data plus the card feed |
| `notifier` | Web push, plus optional Telegram bot linked by a one-time code | No email required |
| `status` | Public page: BIN status, float balance, filler uptime, open orders, last cashback root | Required before launch |

## 5. Data (Postgres, Drizzle)

```sql
accounts(id uuid pk, address bytea unique, number char(8) unique, device_pubkey bytea, tier smallint, created_at timestamptz, frozen bool default false)
cards(id uuid pk, account_id uuid fk, provider text, provider_card_id text unique, card_ref bytea unique, status text, last4 char(4), created_at timestamptz)
reload_orders(id bigint pk /* escrow id */, account_id uuid, card_id uuid, amount numeric(20,6), fee numeric(20,6), status text /* open|filled|refunded */, provider_ref text, opened_tx bytea, settled_tx bytea, deadline timestamptz, auto bool, created_at timestamptz)
card_balances(card_id uuid, at timestamptz, balance numeric(20,6), source text, primary key(card_id, at))
card_txns(id text pk /* provider txn id */, card_id uuid, at timestamptz, amount numeric(20,6), currency char(3), mcc char(4), merchant text, status text, eligible bool)
autoreload_policies(account_id uuid pk, floor numeric, target numeric, daily_cap numeric, max_per_reload numeric, expires_at timestamptz, session_key_addr bytea)
cashback_epochs(epoch int pk, root bytea, total numeric, pool_balance numeric, scale numeric, posted_tx bytea, claimable_at timestamptz)
cashback_leaves(epoch int, account_id uuid, amount numeric, basis text /* spend|spent_reload */, primary key(epoch, account_id))
fees(id bigserial pk, order_id bigint, amount numeric, split_tx bytea, at timestamptz)
risk_events(id bigserial pk, account_id uuid, kind text, detail jsonb, action text, at timestamptz)
```

## 6. API (tRPC procedures)

`auth.challenge`, `auth.verify` · `account.get`, `account.balance`, `account.history` · `card.create`, `card.get`, `card.secrets` (device-encrypted), `card.freeze`, `card.unfreeze` · `reload.quote(amount)` → `{fee, total, capLeft}`, `reload.build(amount)` → UserOp to sign, `reload.status(id)` · `autoreload.get`, `autoreload.build(rules)` → install (or replace) the permission, `autoreload.revokeBuild` · `cashback.epochs`, `cashback.proof(epoch)` · `pay.lookup(number)`, `pay.build(number, amount)` · `passkeys.list`, `passkeys.addBuild`, `passkeys.removeBuild` · `fund.routes(asset, fromChain)` (Relay, canonical bridge, KyberSwap/0x quotes) · `statements.list`, `statements.get(month, csv|pdf)`.

As built (M8a/M8b): every `*Build` returns an unsigned UserOp that the browser checks against the compiled contract addresses before the passkey signs it, then `ops.submit`. An account's first operation also registers its 8-digit Zelto number. A second passkey lives on an exact copy of the WebAuthn validator (`webAuthnValidator2` in the deployment record) installed as a non-root validator.

Webhooks: `POST /hooks/card/:provider` (signature verified) for transactions, balance changes and card status.

## 7. Flows

**Reload (manual):**
1. The app calls `reload.quote` and then `reload.build`. The user signs one UserOp with the passkey: `USDC.approve` + `ReloadEscrow.open`, gas sponsored.
2. The indexer sees `ReloadOpened` within about 0.5 s. The filler takes the lock, runs the risk check, and calls `reloadCard(cardId, amount, key=orderId)`.
3. When the supplier confirms, the filler calls `fill(id, keccak(providerRef))`. The app shows "Loaded" with the reference.
4. If anything fails, the filler stops, and at the 15 min deadline the app (or anyone) calls `refund(id)`. The user gets amount and fee back.

**Auto-reload:** the keeper reads `getCardBalance`. If it is below the floor, it opens `target − balance`, capped by `maxPerReload` and `dailyCap`, through the session key. The rest is the same as a manual reload.

**Cashback (weekly, Monday 00:00 UTC):**
1. Eligible spend comes from `card_txns` (settled, not refunded, MCC not excluded). Fallback without a feed: `spent_reload` = the sum over reloads of `(balance_before_reload + reload) − balance_before_next_reload`, floored at 0.
2. `rate = base × tierMultiplier`. `total = Σ`. If `total` exceeds the distributor balance, apply `scale = balance / total`.
3. Build the Merkle tree, publish the leaves CSV to IPFS and the status page, and post the root. It is claimable after 24 h. The app batches the claim into the user's next UserOp for free.

As built in M7 (`services/cashback`): eligible spend = settled USD purchases minus refunds/reversals in the week, floored at 0; top-ups and other credits never count. Base rate 1.0%, tier multipliers ×1 / ×1.25 / ×1.5 / ×2 from `ZELTStaking.tierOf` at run time. The pool is the distributor's `available()` (balance minus what earlier epochs still owe), so a scaled epoch never overdraws it; amounts round down and leaves under $0.01 are dropped. Epoch = weeks since Monday 2026-01-05. The leaves CSV is kept in `cashback_runs` until IPFS and the status page exist (M9). Unclaimed amounts return to the pool via `expire` after 180 days. The `spent_reload` fallback is not built: izipay has a transaction feed.

**Freeze:** one UserOp revokes the auto-reload session key, and the API calls `freezeCard`. Both must succeed. A failure on either shows a red state until it is fixed.

**Funding:** `fund.routes` returns Relay quotes for USDC from Arbitrum, Base, Ethereum and HyperEVM into 99901, the canonical HyperEVM → Elysium deposit, and on-Elysium swaps HYPE/kHYPE → USDC (KyberSwap first, 0x second, minimum two-pool price agreement within 1%). No fiat on-ramp lands on 99901, so the app links out to ramps and never embeds one under the Zelto name.

## 8. Risk controls (app-side)

- Screening of deposit sources and reload orders against sanctions lists and known exploit addresses. A hit blocks the order before `fill`, and it refunds at the deadline.
- Velocity rules: new accounts get a $250 per day reload cap for 7 days. Then tier caps apply, always under the program's limits.
- Geofence for card creation and reload by IP, mirroring the card program's country list. EEA card ordering is reviewed before July 2027 (EU AMLR Article 79(2); read the article text first).
- No card balance above the supplier's single-card limit. Default auto-reload target $150, user-raisable within caps.
- Program redundancy: the adapter supports two providers. A BIN shutdown switches new cards to provider B with the same reload button and is posted on the status page.

As built in M9a: free lists only (OFAC SDN.XML daily, `services/risk/lists/exploits.json` with public sources) behind a `Screener` interface. A listed source of USDC received (indexed USDC `Transfer`, including Zelto-to-Zelto payments) or a listed order account puts a reload hold on the account; holds are cleared by an operator (`bun run risk -- clear`). Caps: $250 per UTC day for the first 7 days, always under the escrow's per-account day cap (`capLeft`). Region: DB-IP Country Lite by the request's `X-Real-IP`; blocked `CU IR KP SY RU BY` until izipay's list arrives; an IP the database cannot place is allowed. Every decision is a `risk_events` row.

The reload amount is bounded on chain as well (M9a, Task 12b). `ReloadEscrow.open` takes a `maxTotal` and reverts `TotalAboveMax` if `amount + cost + fee` exceeds it. A manual reload is therefore capped by the total the passkey signed, even if the escrow admin raises costs or fees after the quote. An auto-reload is capped by the `maxTotal` the keeper passes, which `AutoReloadPolicy` bounds by `maxPerReload` and the day's sum by `dailyCap`; both limits count the fees. The escrow takes a `firstId` at construction, so a replacement escrow continues the old order ids (the order id is the `reload_orders` primary key). The admin-path review (every state-changing contract function: access, what it moves, why) is recorded in `contracts/admin-paths.json`; `bun run check:admin-paths` fails when a function is missing or stale.

## 9. Testing and launch gates

- Foundry unit, fuzz and invariant tests for every contract. Fork tests against the Robinhood Chain testnet (46630).
- `filler` chaos test: kill the supplier mid-reload 100 times. Each time the order must end refunded or filled, never stuck.
- Admin-path test: no function in any deployed contract can move an open order's funds or a user's balance (scripted selector scan plus manual review).
- A security review by an outside reviewer before mainnet. Findings go private first.
- Launch gates: the RIP-7212 check is done, the ECDSA validator for the Google/Apple signer is on 99901, Relay into 99901 is tested with real money, canonical exit time is measured once, the status page is live, and the "if the card program stops" page is published.

## 10. Milestones (one Claude Code session each)

| # | Milestone | Done when |
|---|---|---|
| M1 | Repo, CI, Elysium configs, RIP-7212 probe, Kernel + WebAuthn account on Robinhood testnet 46630 | Passkey account deploys and sends USDC on testnet |
| M1b | Google/Apple second signer: ECDSA validator install, equal-key sends, recovery path | ECDSA-only UserOp sends USDC; ECDSA key installs a new passkey that then sends USDC |
| M2 | `ReloadEscrow` + invariant tests | 100% branch coverage, invariants hold for 10k runs |
| M3 | `FeeSplitter`, `CashbackDistributor`, `NumberRegistry`, `ZELTStaking`, burn router (ZELT itself comes from the launchpad) | Unit and fork tests green |
| M4 | Indexer + Postgres schema + API auth | Events land in the DB within 1 s on testnet |
| M5 | `card-adapter` (izipay) against the sandbox (ported izipay mock) + `filler` + refund keeper | End-to-end reload on the sandbox, refund path proven (`bun run m5:testnet`) |
| M6 | `AutoReloadPolicy` + `SessionKeySigner` + keeper | Session key cannot call anything but `open` to the user's own card (`bun run m6:testnet`: 15+ other uses refused at validation) |
| M7 | Cashback engine + claim calls (claim button wired in M8) | Simulated week pays the right leaves, pro-rata scaling tested (`bun run m7:testnet`: three accounts at real tiers 0/2/3, second epoch at 50% scale, proofs checked against the chain) |
| M8a | Web app wired to the API: passkey onboarding and sign-in, balance and activity, card issue/details/freeze (Zelto-side: reloads and auto-reload stop; the card balance stays spendable), reload + refund, cashback claim | `bun run test:local:m8a` in CI (Chromium + virtual passkey, tampered op refused before signing), real passkey in desktop Chrome, `bun run m8a:testnet` |
| M8b | Auto-reload rules UI, pay a Zelto number, monthly statements (CSV, PDF), a second passkey | `bun run test:local:m8b` in CI (two Chromium users, tampered payee and lying lookup refused before signing, keeper reload, second passkey signs in and signs, statements), `bun run m8b:testnet` |
| M8c | HTTPS hosting with the API on the same origin: https://zelto-bank.com (VPS, Docker Compose, host nginx + Let's Encrypt), testnet banner, labelled test cards, faucet once a day, relayer gas floor, rate limits, per-page CSP | `bun run smoke:live` (create, faucet, test card, pay by number on the live origin); Lighthouse reports in `docs/lighthouse/`; passkey matrix in `docs/passkey-matrix.md` |
| M9a | Risk controls (screening, holds, new-account cap, geofence), filler chaos test, admin-path scan + attacker test; reload total bound (`maxTotal`) | Chaos test (100 seeded runs) and both admin-path checks in CI; `bun run test:local:m9a` in CI; deployed, `bun run smoke:live` passes |
| M9b | Status page, provider B stub | Status page live; provider B switch tested |
| M10 | Mainnet deploy (fresh deployer, fresh multisig), closed beta | 100 accounts, every fill reviewed for 7 days |

## 11. Honest limits

- A filled reload is off chain under the card program. Zelto cannot claw it back or prove on chain that it landed.
- The cashback rate depends on fee volume. It is paid from collected fees only and can scale down.
- Elysium has one sequencer. If it stops, balances are safe but reloads pause. Users can force-include through the HyperEVM delayed inbox.
- A user who turns on the Google/Apple signer gives it full power over the account. Whoever takes over that Google or Apple login can move everything.
- No ID upload in the app does not mean the card program has no rules. Its terms win.
- Unverified until tested: RIP-7212 on 99901, Relay fees and fill times into 99901, the real canonical exit time, and every supplier capability in §2.
