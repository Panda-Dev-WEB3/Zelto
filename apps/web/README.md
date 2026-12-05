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

The full flow runs in a real browser in CI: `bun run test:local:m8a` (root) drives the built dashboard in headless Chromium with a virtual passkey against the chain, API, filler, indexer and izipay mock.

## Not production-ready yet

`/dashboard` talks to the API (M8a): passkey onboarding and sign-in, balances and activity, card issue, card details, reload and refund, freeze, cashback claim, and the test-USDC faucet. Every money-moving operation is built by the API, checked in the browser against the contract addresses compiled into the bundle, and signed with the passkey.

Still to come (M8b): auto-reload rules, pay-a-user, statements, passkey and guardian management (these show "Coming soon"), HTTPS hosting with the API on the same origin, Lighthouse ≥ 90, and the iOS / Android / desktop passkey matrix. Passkeys need a domain: open the preview as `http://localhost:4178`, not `127.0.0.1`. Don't host `/dashboard` publicly before M8b.
