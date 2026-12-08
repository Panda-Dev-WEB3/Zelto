# @zelto/web

The Zelto website: marketing pages plus the `/dashboard` app.

```sh
bun run web:dev     # build the dashboard, serve http://localhost:4178 (PORT=...), /trpc proxied to API_URL (default :8787)
bun run web:build   # bundle src/dashboard -> site/dashboard/app.js + app.css (ZELTO_DEPLOYMENT=... picks the contracts)
bun run web:check   # build + site check + dashboard view-model checks (CI runs this)
```

## Layout

| Path | What |
|---|---|
| `site/` | The deployable static site. Upload it as-is to a static host with clean URLs (`/about` → `/about/index.html`) and `404.html` for unknown paths. Don't rewrite every path to `/dashboard` (no blanket SPA fallback). |
| `site/modules/` | Compiled page modules and their runtime. They are build output, not authoring source: edit with care and run `web:check` afterwards. |
| `site/zelto.js`, `site/zelto.css` | Zelto behaviour layered on the pages: fixed navigation, extra sections, social "coming soon" dialogs, page titles, and a capture-phase submit blocker so no form on the marketing site sends anything. |
| `site/sections/` | Two same-origin iframe sections (era dial, segment stack). They must stay same-origin for resize messaging. |
| `site/fonts/` | Every font is self-hosted: Inter, Baskervville, Geist, Red Hat Mono, Sora, Instrument Sans and League Gothic, all from Fontsource under the SIL OFL 1.1 (`fonts/licenses/`). |
| `src/dashboard/` | Dashboard source (React 19): `app.jsx` (shell, data, actions), `views.jsx`, `dialog.jsx`, `onboarding.jsx`, `model.js` (API data → view state), `api.js` (tRPC over fetch), `session.js` (passkey sign-in, sliding session), `sign.js` (check, sign, submit an operation), `config.js` (chain + contracts compiled in). |
| `scripts/` | `build-dashboard.ts` (Bun bundler; defines `ZELTO_CONFIG` from the deployment JSON), `serve.ts` (local preview on 127.0.0.1 with the `/trpc` proxy), `check.ts` (site checks), `dashboard-check.mjs` (view-model checks). |
| `assets/stock-manifest.json` | Provenance of the Pexels photos used: IDs, licence and checksums. |

The original photos and brand renders (about 335 MB) are not in git. The site only ships resized derivatives. Pexels' licence doesn't allow redistributing unmodified originals as standalone stock.

## What `web:check` enforces

- No page, stylesheet, image or font loads from another origin, and no form has an action. Visitors' browsers only talk to the Zelto host, so a strict CSP is possible.
- Every `/assets`, `/fonts`, `/modules` and `/sections` reference resolves to a file.
- No leftover builder or template markers.
- Public copy avoids the spec's "never say" list (`docs/spec/overview.md` §9).
- Dashboard view model: amount input, base-unit rounding (never up), API history → activity and orders, cashback claimability, filtering, and CSV escaping.

The full flow runs in a real browser in CI: `bun run test:local:m8a` and `bun run test:local:m8b` (root) drive the built dashboard in headless Chromium with virtual passkeys against the chain, API, filler, indexer, keeper and izipay mock.

## Not production-ready yet

`/dashboard` talks to the API (M8a, M8b): passkey onboarding and sign-in, balances and activity, card issue, card details, reload and refund, freeze, cashback claim, the test-USDC faucet, auto-reload rules, payments by Zelto number, monthly statements (CSV, PDF) and a second passkey. Every money-moving operation is built by the API, checked in the browser against the contract addresses compiled into the bundle, and signed with the passkey.

The browser resolves a Zelto number on chain itself (`ZELTO_RPC_URL` at build time, default the Robinhood testnet RPC) and refuses to pay if the API's answer differs.

The recovery guardian and the Google/Apple signer in the UI come later ("Coming soon"). Passkeys need a domain: open the local preview as `http://localhost:4178`, not `127.0.0.1`.

## Hosting (M8c)

The hosted testnet is https://zelto-bank.com. The API serves `site/` itself (`WEB_ROOT`), on the same origin as `/trpc`, so passkeys and the CSP need no cross-origin exceptions. See `deploy/` and `scripts/deploy-vps.ts`.

- **CSP per page.** At startup the server hashes each HTML page's inline scripts (sha256) and sends a page-specific `script-src`. Editing an inline script needs no list update; adding a remote script is refused by the CSP. Line endings are normalised to LF before hashing, as the browser does, so CRLF checkouts hash the same.
- **Dashboard bundle.** `build-dashboard.ts` writes `app-[hash].js` / `.css` and `site/dashboard/index.html` from `src/dashboard/index.html`. None of them are in git; the image builds them.
- **Cache.** Hashed files (`/modules/*.XXXXXXXX.mjs`, `dashboard/app-*`, `/fonts/`) are immutable for a year; `/assets` 30 days; HTML no-cache; API no-store.
- **Images.** `python apps/web/scripts/image-variants.py` writes `NAME.w160/w480/w960.webp` next to each image, gives the static pages `srcset` + lazy loading and records the widths for `zelto.js`, which applies them after the page runtime renders. Re-run it after adding or replacing an image.
- **Testnet.** The site shows a testnet notice; the dashboard shows a banner and labels the card "TEST CARD". Remove both at mainnet (M10).
- **Deferred page runtime.** The page runtime (React hydration + motion) costs about 3.5 s of main thread on a mid-range phone, so it loads on the visitor's first pointer, touch, key, wheel, scroll or focus. `python apps/web/scripts/defer-runtime.py` marks its entry script and module preloads inert in every page (idempotent; re-run after re-exporting pages); `zelto.js` starts them. Until then the server-rendered page stands on its own:
  - links work; the hero title is drawn by CSS (`zelto.css`, the canvas title only exists after hydration) and fades in on ≥ 700 px as the runtime would;
  - appear animations run on the copy for the active breakpoint (the page's own animator only animates the first copy) and hold their end state;
  - `enhance()` changes attributes only; structural changes (`structure()`) wait for hydration, or it would not match the page; heading levels are computed when idle;
  - a tap on something the runtime handles (an FAQ question, say) is replayed once its target belongs to the runtime, 15 s after the tap at most. Some parts hydrate seconds after the rest on a slow phone, or are rendered afresh, so the tap is re-found by layer name and text;
  - the hero effect and carousel start on the first interaction.
- **Lighthouse (mobile).** Home 97–98 / 100 / 100 / 100 (LCP 1.4 s, TBT 140–270 ms, CLS 0; desktop 97); dashboard 100 / 100 / 100 / 100. Reports in `docs/lighthouse/`.
