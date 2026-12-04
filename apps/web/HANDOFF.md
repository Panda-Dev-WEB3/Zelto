# Dashboard backend integration handoff

From the frontend handoff of 4 December 2026, adapted to this repo. Authoritative requirements are in `docs/spec/`. Contracts already built: `ReloadEscrow` (M2, `contracts/src/ReloadEscrow.sol`); passkey accounts and the Google/Apple second signer (M1/M1b, `packages/account`).

## What is implemented

- Six navigable dashboard views with compact mobile headers and six persistent bottom tabs below 600 px. Larger displays retain the supplied dashboard's desktop structure.
- Funding amount/network selection, review, confirmation, and a local balance update.
- Eight-digit recipient lookup against three fixture recipients; payment review, confirmation, validation, and history.
- Separate account USDC and off-chain card balances. Reload fee quotes, pending orders, filled outcomes, deadline-based refund eligibility, and amount-plus-fee refunds.
- Automatic reload evaluation using the floor, target, maximum per order, daily cap, pending-order exclusion, available funds, and permission expiry.
- Freeze and automatic-permission revocation together; unfreeze does not re-enable automatic reload.
- Card detail reveal with a 15-second conceal timer, passkey-name management, guardian-address validation, notifications, and account details.
- Cashback claiming, the 80/10/5/5 allocation display, activity search/type/month filtering, transaction detail dialogs, and formula-safe CSV exports.
- Reload settlement/refund exclusivity and duplicate-action checks, integer-cent frontend calculations, persistence, and cross-tab storage synchronization.
- Original marketing motion, transitions, carousels, accordion behavior, related-article navigation, and collection queries. The added dial retains drag/touch/keyboard control, previous/next controls, and pause motion. The stack retains expandable panels and animated allocation bars.

## Local behavior that must be replaced

`initialState()` supplies fixture balances, historical transactions, an account number, and rewards. `PEOPLE` is a fixture recipient lookup. The browser storage key is `zelto-account-v2`. Passkey entries are labels, not WebAuthn credentials. The revealed PAN/expiry/CVV in JSX are fixed fixture values. Funding does not bridge assets. “Confirm” does not sign a UserOp. A 4.5-second timer currently fills local reload orders; the browser evaluates automatic-reload rules every second. A page that stays closed past a pending order's deadline exposes refund eligibility on return.

These behaviors provide working frontend interactions only. Remove the fixtures, card secret literals, local settlement timer, and browser keeper for production. Never trust localStorage as a ledger, credential store, permission source, or server authorization input. Do not carry preview activity or balances into real accounts.

The current frontend caps individual reloads and daily automatic reloads at 250 USDC and quotes a 1.5% fee. These are configuration placeholders based on the supplied planning documents, not supplier-confirmed terms. The backend specification's initial-account caps and later-tier limits must drive actual quotes. The UI currently accepts two decimal places and uses integer cents. Backend/chain amounts require exact six-decimal USDC atomic units, represented as integer strings or bigint, never floating-point arithmetic.

## Integration map

The procedure names below come from the supplied backend specification; they are not implemented APIs in this repository.

| UI / source action | Required integration | Completion criterion |
| --- | --- | --- |
| Account load / session | `auth.challenge`, `auth.verify`, `account.get`, `account.balance` | Verified WebAuthn session, deterministic Kernel v3 address, indexed USDC balance, and separately fetched card balance |
| Add USDC / `fund` | `fund.routes(asset, fromChain)` | Quote route, show fees/ETA, request actual signing, follow bridge/transfer status, then reconcile confirmed receipt |
| Card creation / first-use onboarding | `card.create`, `card.get` | One persistent virtual card, supplier eligibility and terms, dated region/limit information |
| Card details | `card.secrets` or issuer-hosted secure iframe | Never persist or log PAN/CVV; use `no-store` and device encryption if a hosted display is unavailable |
| Reload / `reload` | `reload.quote`, `reload.build`, `reload.status` | Authoritative quote and cap; sponsored signed approve/open UserOp; supplier reference and on-chain fill tracked separately |
| Refund / `refund` | Escrow `refund(id)` UserOp plus indexed outcome | Only after contract deadline and only if unfilled; amount plus fee returns to the correct account exactly once |
| Rules / `rules`, `revoke` | `autoreload.set`, `autoreload.clear` | Signed destination-locked session permission; own-card only; floor/target/daily/per-order caps; expiry at most 90 days |
| Freeze / `freeze` | `card.freeze` and on-chain permission revocation | Show separate issuer and revocation progress; retry partial failure; do not report total success until both are confirmed |
| Unfreeze / `unfreeze` | `card.unfreeze` | Confirm issuer state and leave auto-reload off until newly authorized |
| Pay / `pay` | `pay.lookup(number)`, `pay.build(number, amount)` | Resolve real registry address, reject self/invalid account, show recipient, obtain signature, reconcile receipt |
| Rewards / `claim` | `cashback.epochs`, `cashback.proof(epoch)`, distributor claim | Claimable epoch after challenge window, proof/amount verification, actual receipt, then balance refresh |
| Activity / exports | `account.history`, `statements.list`, `statements.get(month)` | Merge indexed account events and issuer feed, paginate, deduplicate, and produce account-scoped CSV/PDF |
| Access controls | WebAuthn enrollment/removal and Kernel validator/guardian flows | Real device challenges and signed changes; protect the last access method; Zelto has no recovery authority |
| Notifications | Authenticated notifier / web push | Permission-aware delivery; read state persisted per account |

## Important implementation details

- Use the documented Bun / Hono / tRPC v11 / Drizzle / Postgres / Redis + BullMQ / viem backend architecture, or an explicitly approved equivalent. There are no backend services, database migrations, Solidity contracts, signing keys, or deployed addresses in this frontend package.
- Mainnet is Elysium 99901; the testnet is Robinhood Chain testnet 46630 (Elysium testnet 99801 is not used). Validate RPCs, EntryPoint versions, bundler/paymaster support, RIP-7212, route availability, and supplier capabilities before integration.
- The supplier API is an explicit unresolved prerequisite in the original backend specification. Confirm reloads, idempotency, balance queries, card secrets, freeze/unfreeze, settlement destinations, transaction feeds, limits, and supported regions.
- Preserve the escrow invariant: an order is open, filled, or refunded, never more than one. The user interface must survive retries, delayed events, reloads, and reconnects without double submission or credit.
- Use idempotency keys for money-moving requests. Bind server requests to the authenticated smart account; never accept an arbitrary account or card destination from the UI.
- Replace the local daily-cap computation with contract-enforced and server-reconciled accounting. Run the keeper server-side, using the bounded session key and issuer balance feed, not a browser timer.
- A contract fill proves the allowed settlement movement; it does not itself prove off-chain card credit. Preserve issuer references and reconcile both legs.
- Cashback must be funded only from collected fees, with the documented 80/10/5/5 split, weekly epochs, 24-hour challenge period, pro-rata scaling if required, and 180-day rollover. Do not infer rewards solely from frontend activity.
- The current front end has no HYPE/kHYPE swap signing, actual bridge execution, card onboarding/eligibility workflow, PDF generator, production status page, token staking transaction flow, or phone-wallet provisioning. Implement these from the specification where required for launch; provider-dependent features must follow confirmed capability.
- Handle authoritative loading, empty, stale, offline, timeout, rejected-signature, insufficient-funds, quote-expiry, duplicate, and partial-failure states. Local success toasts are not sufficient for a backend action.
- Keep credentials server-side. Configure RPCs, card-provider secrets, signing services, database/Redis URLs, and webhook verification in the receiving repository's deployment environment. No secrets are included here.

## Presentation constraints to retain

Use the Zelto plum, lilac, white palette and supplied artwork. Do not add contact or newsletter forms: the marketing site collects no personal data. Keep all Dashboard buttons on the new application. Keep social icons on their local Coming soon dialog until real destinations are supplied. User-facing copy intentionally describes the final product; do not add development/demo wording. Verify that production claims match the integrated capabilities before release.
