# Dashboard backend integration handoff

From the frontend handoff of 4 December 2026, adapted to this repo. Authoritative requirements are in `docs/spec/`. Contracts already built: `ReloadEscrow` (M2, `contracts/src/ReloadEscrow.sol`); passkey accounts and the Google/Apple second signer (M1/M1b, `packages/account`).

## Status after M8b (5 December 2026)

The fixture store, browser keeper, settlement timer and card-secret literals are gone. The dashboard reads and writes through the API (`services/api`, procedures in `src/webapp.ts` and `src/router.ts`); design: `docs/superpowers/specs/2026-12-05-m8a-web-app-design.md` and `docs/superpowers/specs/2026-12-05-m8b-features-design.md`.

How signing works: the API builds the unsigned UserOp and stores it for 5 minutes. The browser (`packages/client`, `src/dashboard/sign.js`) recomputes its hash, decodes every Kernel call and compares it with the contract addresses compiled into the bundle and with the summary on screen, and only then asks the passkey to sign the hash. The API verifies the assertion and submits. A mismatch stops before the passkey prompt.

| UI action | API | State |
| --- | --- | --- |
| Create account / sign in | `account.register`, `auth.passkeyBegin` / `passkeyFinish`, `auth.refresh` | Wired. Discoverable passkey, one touch to sign in; once deployed, the key is checked on chain |
| Balances, activity | `account.get`, `account.balance`, `account.history`, `card.get`, `cashback.epochs` | Wired; polls every 3 s while a reload or issuance is in flight, else 30 s |
| Add USDC | Account address + `ops.faucetBuild` (testnet only) | Wired; bridging/routes are not built |
| Issue card | `card.create` | Wired; cardholder email is a per-account relay address |
| Card details | `card.secretsBegin`, `card.secrets` | Wired: step-up passkey (60 s), sealed to a non-extractable device key (ECDH P-256 + AES-GCM), shown 15 s, `no-store` |
| Reload / refund | `reload.quote`, `reload.build`, `reload.refundBuild`, `ops.submit` | Wired |
| Freeze / unfreeze | `card.freeze`, `card.unfreeze` | Wired, Zelto-side: reloads refused and auto-reload revoked; izipay has no card freeze, so the card balance stays spendable (said in the UI) |
| Claim cashback | `ops.claimBuild` (claims are also appended to any other operation) | Wired |
| Auto-reload rules | `autoreload.get`, `autoreload.build`, `autoreload.revokeBuild` | Wired: installs (or replaces, in one op) the Kernel permission whose session key the keeper derives; the browser checks the policy, signer, rules and escrow-only approval |
| Pay a Zelto number | `pay.lookup`, `pay.build` | Wired: the browser resolves the number on chain itself and refuses if the API disagrees; the first operation of an account registers its own number |
| Monthly statements | `statements.list`, `statements.get` | Wired: CSV and a server-built PDF per calendar month (UTC) |
| Second passkey | `passkeys.list`, `passkeys.addBuild`, `passkeys.removeBuild` | Wired: a copy of the WebAuthn validator holds the second key; sign-in and signing with either passkey |
| Recovery guardian, Google/Apple signer in the UI | — | Later ("Coming soon" in the UI) |

## Presentation constraints to retain

Use the Zelto plum, lilac, white palette and supplied artwork. Do not add contact or newsletter forms: the marketing site collects no personal data. Keep all Dashboard buttons on the new application. Keep social icons on their local Coming soon dialog until real destinations are supplied. User-facing copy intentionally describes the final product; do not add development/demo wording. Verify that production claims match the integrated capabilities before release.
