# M8c: go-live on the testnet (design)

Approved 2026-12-06. M8b built the features; M8c puts them on a public HTTPS origin.

## Decisions (user)

- Host: an existing VPS shared with other projects (host nginx + certbot, apps in `/opt/<app>`, ports bound to
  127.0.0.1). A Zelto-only server is advised for mainnet (M10).
- Domain: the final domain now, `zelto-bank.com` (apex canonical, `www` redirects). Passkeys are bound to it.
  Flagged to the user: "bank" is on the spec's never-say list (overview §9) and §6 says "Not a bank".
- Access: public, every dashboard screen says TESTNET.
- Cards: the izipay mock in sandbox mode; cards are labelled as test cards that cannot pay anywhere. Live izipay is a
  configuration change later.

## Layout on the VPS

`/opt/zelto/src` is a clone of the public repo; `/opt/zelto/.env` (root, 0600) holds the secrets; `/opt/zelto/data`
holds the Postgres volume, the izipay mock snapshot and nightly dumps.

One Docker image (Bun, the repo with dependencies and the built site) runs as Compose services:

| Service | Command | Notes |
| --- | --- | --- |
| `app` | `services/api/src/main.ts` with `WEB_ROOT` | API + static site + dashboard in one process; `127.0.0.1:8790` on the host |
| `indexer` | `services/indexer/src/main.ts` | |
| `filler` | `services/filler/src/main.ts` (new) | relayer key = escrow operator |
| `keeper` | `services/keeper/src/main.ts` (new) | `KEEPER_SESSION_SECRET` shared with `app` |
| `cashback` | `services/cashback/src/main.ts` (new) | hourly check; runs the week that ended once, then expiries |
| `izipay` | `services/izipay-mock/src/main.ts` (new) | internal network only; state snapshot in `/data` |
| `db` | Postgres 17 | internal network only |
| `backup` | `pg_dump` nightly, 14 kept | |

Host nginx: `zelto-bank.com` → `127.0.0.1:8790`, certbot certificate, `www` → 301 apex, HTTP → HTTPS, gzip,
rate limits (`/trpc` 10 r/s per IP with burst; account creation and faucet tighter).

## Production server (`app`)

`WEB_ROOT` makes the API also serve the static site: clean URLs, the site's 404, `/dashboard`. Headers on every
response: Content-Security-Policy (`default-src 'self'`, `connect-src 'self'` + the chain RPC, no inline script),
`Strict-Transport-Security` (1 year, no preload), `X-Content-Type-Options`, `Referrer-Policy`,
`Permissions-Policy`, `frame-ancestors 'none'`. Cache: hashed or versioned assets `immutable` for a year, HTML
`no-cache`, API `no-store`. `GET /healthz` answers the DB and chain head.

## Public-testnet guardrails

- Faucet: once per account per 24 h (`ops.faucetBuild` refuses earlier with the time left).
- Relayer gas floor (`RELAYER_MIN_ETH`, default 0.002): below it, building operations answers "Testnet is busy:
  try again later" and the floor is logged. The user tops the relayer up before announcing the link.
- nginx rate limits as above.

## Labelling

TESTNET banner on every dashboard screen (from `ZELTO_CONFIG.testnet`), "Test card: cannot be used for payments"
on the card whenever the API reports a sandbox supplier, and a small testnet notice on the marketing pages.

## Lighthouse

All four categories ≥ 90, mobile profile, on `/` and `/dashboard`, measured with the Lighthouse CLI against the live
origin and saved in `docs/lighthouse/`. Work found by the baseline: code splitting, compression, cache lifetimes,
image sizes, font preload, and the Accessibility / Best Practices / SEO findings.

## Deploy

`bun run deploy:vps` from the developer machine: refuses unless `HEAD` is pushed, then over SSH `git fetch` +
checkout of that commit, `docker compose build`, migrations, `up -d`, and waits for `/healthz`. The hosted site is
always a pushed commit.

## Proof (done-when)

1. `https://zelto-bank.com` serves the site, the dashboard and the API; `www` and HTTP redirect.
2. Lighthouse ≥ 90 in all four categories on both pages (reports committed).
3. `bun run smoke:live`: Chromium with a virtual passkey against the live origin creates an account, gets test USDC,
   issues a test card and pays a second user.
4. Passkey matrix (`docs/passkey-matrix.md`): desktop Chrome and Edge tested by Claude; iPhone Safari, Android
   Chrome, desktop Safari and Firefox, and a second passkey added from a phone by QR, ticked by the user.
