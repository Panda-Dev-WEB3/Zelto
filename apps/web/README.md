# @zelto/web

The Zelto website: marketing pages plus the `/dashboard` app.

```sh
bun run web:dev     # build the dashboard, serve http://127.0.0.1:4178 (PORT=... to change)
bun run web:build   # bundle src/dashboard -> site/dashboard/app.js + app.css
bun run web:check   # build + site check + dashboard logic checks (CI runs this)
```

## Layout

| Path | What |
|---|---|
| `site/` | The deployable static site. Upload it as-is to a static host with clean URLs (`/about` → `/about/index.html`) and `404.html` for unknown paths. Don't rewrite every path to `/dashboard` (no blanket SPA fallback). |
| `site/modules/` | Compiled page modules and their runtime. They are build output, not authoring source: edit with care and run `web:check` afterwards. |
| `site/zelto.js`, `site/zelto.css` | Zelto behaviour layered on the pages: fixed navigation, extra sections, social "coming soon" dialogs, page titles, and a capture-phase submit blocker so no form on the marketing site sends anything. |
| `site/sections/` | Two same-origin iframe sections (era dial, segment stack). They must stay same-origin for resize messaging. |
| `site/fonts/` | Every font is self-hosted: Inter, Baskervville, Geist, Red Hat Mono, Sora, Instrument Sans and League Gothic, all from Fontsource under the SIL OFL 1.1 (`fonts/licenses/`). |
| `src/dashboard/` | Dashboard source (React 19). `store.js` is the browser-local state adapter that the backend integration replaces (see `HANDOFF.md`). |
| `scripts/` | `build-dashboard.ts` (Bun bundler), `serve.ts` (local preview, 127.0.0.1 only), `check.ts` (site checks), `dashboard-check.mjs` (state-logic checks). |
| `assets/stock-manifest.json` | Provenance of the Pexels photos used: IDs, licence and checksums. |

The original photos and brand renders (about 335 MB) are not in git. The site only ships resized derivatives. Pexels' licence doesn't allow redistributing unmodified originals as standalone stock.

## What `web:check` enforces

- No page, stylesheet, image or font loads from another origin, and no form has an action. Visitors' browsers only talk to the Zelto host, so a strict CSP is possible.
- Every `/assets`, `/fonts`, `/modules` and `/sections` reference resolves to a file.
- No leftover builder or template markers.
- Public copy avoids the spec's "never say" list (`docs/spec/overview.md` §9).
- Dashboard logic: money precision, funds conservation, reload fill/refund exclusivity and deadlines, duplicate prevention, freeze and revocation, auto-reload limits, rewards, and CSV escaping.

## Not production-ready yet

`/dashboard` runs on browser-local fixtures:
- sample balances and history;
- a fixed card number, expiry and CVV in JSX;
- a 4.5 s timer that "fills" reloads;
- a browser-side auto-reload keeper.

Its copy is written as the final product, so **don't host `/dashboard` publicly until it's wired to the real backend**. `HANDOFF.md` maps each UI action to the API procedures and contracts that replace the fixtures.
