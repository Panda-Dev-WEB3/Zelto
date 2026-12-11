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
| `services/api` | Hono + tRPC v11. Sign-in with the smart account (EIP-4361 message, ERC-1271 / ERC-6492 signature) or with a passkey (one touch, key checked on chain once deployed), 15-minute JWT sliding up to 12 h; web-app procedures: account, card (issue, step-up + device-sealed details, freeze), reload, cashback claim, test-USDC faucet, auto-reload settings, pay a Zelto number, second passkey, monthly statements (CSV, PDF); operations are built here and signed in the browser |
| `packages/client` | Browser side of passkey signing: WebAuthn create/get, the operation check (recomputes the UserOp hash, decodes every Kernel call against the contract addresses compiled into the app, refuses anything else), ECDH + AES-GCM card-details opening |
| `apps/web` | Website: static marketing pages (`site/`) and the `/dashboard` React app wired to the API (passkey onboarding, card, reload, freeze, cashback claim, auto-reload, payments, statements, second passkey); self-hosted fonts, no third-party requests. See `apps/web/README.md` |
| `contracts` | Foundry. `ReloadEscrow` (§3.2: fill or refund; caps behind a 48 h delay; `open` takes a `maxTotal` and never pulls more: for a manual reload that is the total the passkey signed, for an auto-reload the limits count fees too). Every state-changing function is reviewed in `contracts/admin-paths.json`, `FeeSplitter` (80/10/5/5), `CashbackDistributor` (weekly Merkle, 24 h veto, 180-day expiry), `NumberRegistry` (self-registered 8-digit numbers with a Luhn check digit), `AutoReloadPolicy` + `SessionKeySigner` (auto-reload Kernel permission), `ZELTStaking` (tiers; ZELT comes from a launchpad), `BurnRouter` + `UniswapV2Adapter`, `MockUSDC` (test-only) |
| `services/worker` | The hosted operator jobs in one process: filler, auto-reload keeper, weekly cashback and risk screening, sharing the relayer wallet with one nonce manager |
| `packages/risk` | Risk controls (M9a): screening lists (OFAC SDN.XML, `exploits.json`) behind a `Screener` interface, new-account and escrow day caps (`capLeft`), DB-IP Country Lite MMDB reader, reload holds and the `risk_events` trail |
| `services/risk` | Deposit screening (every 30 s; lists daily, then every sender rescreened), filler and keeper risk hooks, operator CLI (`bun run risk -- holds \| hold \| clear \| check`), `bun run risk:geo-update`, `lists/exploits.json` |
| `deploy/` | Hosted testnet (M8c): Dockerfile, compose (Postgres, app, indexer, worker, izipay mock, nightly backup), nginx site + rate limits, server env names; `deploy/README.md` is the post-push runbook (image, region database, escrow redeploy) |
| `scripts/deploy-vps.ts` | Ships a pushed commit to the VPS, builds the image there, restarts, waits for health (`--setup` once: layout, server env, API gas key, nginx, certificate) |
| `scripts/smoke-live.ts` | M8c live check: origin headers and redirects, then two Chromium users with virtual passkeys create accounts, get test USDC, issue a test card and pay each other on https://zelto-bank.com |
| `scripts/m8b-e2e.ts` | M8b end to end: two Chromium users pay each other by Zelto number, auto-reload on, changed and off (keeper reload in between), a second passkey added, used and removed, monthly statements as CSV and PDF |
| `scripts/m8a-e2e.ts` | M8a end to end: the dashboard in headless Chromium with a virtual passkey against chain, API, filler, indexer and izipay mock |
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
bun run test:local:m8a # M8a on the local clone: dashboard in Chromium with a virtual passkey (create, card, faucet, sign in, tampered op refused, reload, details, freeze, claim)
bun run m8a:testnet    # M8a on testnet 46630 (cashback claim skipped: 24 h window)
bun run m8a:manual     # the M8a local stack left running on http://localhost:4178 for a real passkey in your browser
bun run test:local:m8b # M8b on the local clone: pay by Zelto number (tampered payee and lying lookup refused), auto-reload on/changed/off with a keeper reload, second passkey, statements
bun run m8b:testnet    # M8b on testnet 46630
bun run test:local:m9a # M9a on the local clone: a listed sender holds the account, risk -- clear lifts it, $250 new-account cap, blocked-region card refusal
bun run check:admin-paths  # every state-changing contract function reviewed in contracts/admin-paths.json (after forge build)
bun run risk -- holds      # operator: open reload holds; also hold|clear <address> --note "…", check <address>
bun run risk:geo-update    # download DB-IP Country Lite to data/ (the image does this at build time)
CHAOS_SEED=<n> bun test services/filler/src/chaos.test.ts   # re-run one filler chaos seed (100 runs in CI)
bun run deploy:validator2  # deploy the second-passkey validator copy on testnet 46630 and record it (once per chain)
bun run deploy:vps     # hosted testnet: ship HEAD (committed and pushed) to the VPS, build, restart, wait for health
bun run deploy:vps -- --dirty  # ship the working tree as it is (checks before a push; version marked -dirty)
bun run smoke:live     # M8c: the live site end to end with virtual passkeys (spends a little test gas)
bun run test:local:m4-auth  # smart-account sign-in on the local clone (passkey 6492/1271 + second signer)
bun run web:dev        # website on http://localhost:4178, /trpc proxied to API_URL (default :8787); web:check = build + site checks
                       # dashboard with live data: run the API with the web-app env (services/api/src/main.ts header)
bun run probe:p256     # RIP-7212 + infra check on testnet 46630 (or pass an RPC URL)
bun run test:local     # M1 on a local anvil carrying testnet 46630's contract code
ZELTO_P256_FALLBACK=1 bun run test:local   # same, forcing the Solidity P-256 verifier
bun run m1:testnet     # M1 on the real testnet; needs a funded ZELTO_TESTNET_RELAYER_KEY in .env
bun run test:local:m1b # M1b: Google/Apple second signer (install, equal-key sends, recovery) on the local clone
bun run m1b:testnet    # M1b on the real testnet; fresh account per run, keys and result in private/
```

The local run does not fork: anvil cannot fork an Arbitrum Orbit chain on Cancun+ ("Excess blob gas not set"), so the script copies the testnet contracts' bytecode into a fresh anvil instead.
