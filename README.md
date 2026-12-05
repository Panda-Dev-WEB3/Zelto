# Zelto Neobank ($ZELT)

A reloadable virtual card topped up from a USDC balance in a passkey smart account on Elysium (chain 99901), with weekly USDC cashback.

Testing runs on the Robinhood Chain testnet (46630), not the Elysium testnet (99801), which is too unreliable to build on.

Status: building. Nothing is live.
- Product overview: [docs/spec/overview.md](docs/spec/overview.md)
- Backend build spec and milestones M1–M10: [docs/spec/backend.md](docs/spec/backend.md)

`reference/spindle-main/` (git-ignored) is the earlier Spindle codebase, kept locally for reuse of patterns: card provider adapter, indexer, Merkle epochs, keeper lock, auth.

**Blocking unknown:** the card supplier's API surface (backend spec §2). No card code ships until it is answered.

## Layout

| Path | What |
|---|---|
| `packages/chain` | Chain definitions (Elysium 99901, Robinhood testnet 46630), address book of AA infrastructure, RIP-7212 probe, CREATE2 deployer |
| `packages/account` | Passkey Kernel v3.3 account (ZeroDev WebAuthn validator 0.0.3, EntryPoint v0.7), software passkey for tests, `SelfBundler` |
| `packages/db` | Postgres schema (Drizzle), migrations in `packages/db/drizzle`, test-database helper |
| `services/indexer` | Polls Zelto contract logs every 250 ms into Postgres; re-reads the last 64 blocks, rolls back and rebuilds on a reorg; marks finalized blocks |
| `packages/cards` | izipay client (signed requests, outcome-classified errors, never retries a top-up), exact-cents pricing, webhook verification, on-chain `cardRef` |
| `services/filler` | Open reload -> izipay top-up -> pay invoice -> wait for credit -> `escrow.fill`; single writer, persisted steps, refund keeper, review queue |
| `services/keeper` | Auto-reload keeper: card below floor -> session-key UserOp `open` (min of target gap, max per reload, remaining daily cap); derived session keys; logs every decision |
| `services/izipay-mock` | izipay sandbox (ported from Spindle, MIT): signed API, invoices, signed webhooks, fault injection |
| `services/cashback` | Weekly cashback: syncs the izipay transaction feed, eligible spend (purchases minus refunds; top-ups never count) x 1% x tier multiplier, pro-rata scaling to the pool, Merkle tree + CSV, posts the root, expires epochs after 180 days |
| `services/api` | Hono + tRPC v11. Sign-in with the smart account (EIP-4361 message, ERC-1271 / ERC-6492 signature), 15-minute JWT; `cashback.epochs`, `cashback.proof` |
| `apps/web` | Website: static marketing pages (`site/`) and the `/dashboard` React app; self-hosted fonts, no third-party requests. See `apps/web/README.md` |
| `contracts` | Foundry. `ReloadEscrow` (§3.2: fill or refund; caps behind a 48 h delay), `FeeSplitter` (80/10/5/5), `CashbackDistributor` (weekly Merkle, 24 h veto, 180-day expiry), `NumberRegistry` (self-registered 8-digit numbers with a Luhn check digit), `AutoReloadPolicy` + `SessionKeySigner` (auto-reload Kernel permission), `ZELTStaking` (tiers; ZELT comes from a launchpad), `BurnRouter` + `UniswapV2Adapter`, `MockUSDC` (test-only) |
| `scripts/m1b-e2e.ts` | M1b end to end: Google/Apple second signer, equal-key sends, recovery |
| `scripts/m1-e2e.ts` | M1 end to end: counterfactual passkey account deploys and sends USDC |

## Running

```sh
bun install
cd contracts && forge build && forge test && cd ..
bun run contracts:coverage # 100% line + branch coverage gate on contracts/src
bun run contracts:test:ci  # invariants at 10,000 runs (several minutes)
FORK_TESTS=1 bun run contracts:test   # include the fork test against testnet 46630
bun run test           # unit tests
bun run db:up          # local Postgres 17 (docker compose), then: bun run db:migrate
bun run test:services  # indexer + API tests (needs the local Postgres)
bun run indexer        # index testnet 46630 into the local database
bun run api            # API on :8787 (needs JWT_SECRET, 32+ bytes)
bun run m4:testnet     # M4 proof: reloads on testnet, receipt -> DB latency, p95 must be under 1 s
bun run test:local:m5  # M5 on the local clone: reload filled via the izipay sandbox + refund path
bun run m5:testnet     # M5 on testnet 46630 (waits for the 5-minute testnet deadline)
bun run test:local:m6  # M6 on the local clone: auto-reload works, every other session-key use is refused at validation
bun run m6:testnet     # M6 on testnet 46630
bun run test:local:m7  # M7 on the local clone: simulated weeks at real tiers, pro-rata, claim, double claim refused, expiry
bun run m7:testnet     # M7 on testnet 46630: post + proofs (claims saved to private/); next day: bun run m7:testnet -- --claim
bun run test:local:m4-auth  # smart-account sign-in on the local clone (passkey 6492/1271 + second signer)
bun run web:dev        # website on http://127.0.0.1:4178 (web:check = build + site checks)
bun run probe:p256     # RIP-7212 + infra check on testnet 46630 (or pass an RPC URL)
bun run test:local     # M1 on a local anvil carrying testnet 46630's contract code
ZELTO_P256_FALLBACK=1 bun run test:local   # same, forcing the Solidity P-256 verifier
bun run m1:testnet     # M1 on the real testnet; needs a funded ZELTO_TESTNET_RELAYER_KEY in .env
bun run test:local:m1b # M1b: Google/Apple second signer (install, equal-key sends, recovery) on the local clone
bun run m1b:testnet    # M1b on the real testnet; fresh account per run, keys and result in private/
```

The local run does not fork: anvil cannot fork an Arbitrum Orbit chain on Cancun+ ("Excess blob gas not set"), so the script copies the testnet contracts' bytecode into a fresh anvil instead.
