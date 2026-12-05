# M8b: auto-reload settings, pay a Zelto user, statements, second passkey

Approved 2026-12-05. M8 is now three parts: M8a (done, `9ecebb6`), M8b (this), M8c (HTTPS hosting with the API on
the same origin, Lighthouse >= 90, passkeys on iOS, Android and desktop).

Every money-moving action keeps the M8a rule: the API builds the UserOperation, the browser recomputes the hash and
checks every call against contract addresses compiled into the bundle, then the passkey signs.

## 1. Auto-reload settings

- API (`autoreload.*`):
  - `get` -> current rules (floor, target, per-reload max, daily cap, expiry), whether a permission is installed,
    and the last 5 keeper decisions (`autoreload_runs`).
  - `build({ floor, target, maxPerReload, dailyCap, days })` -> one op that installs the permission (and, if one is
    installed, removes it first in the same op). Refused when frozen or when the card is not issued.
    Checks: `0 < floor < target`; `maxPerReload <= escrow perReload`; `dailyCap <= escrow perAccountDay`;
    `maxPerReload <= dailyCap`; `target <= $10,000` (`IZIPAY_MAX_TOPUP_CENTS`, the only card limit izipay documents); `1 <= days <= 90`.
  - `revokeBuild` -> the M6 revoke op.
  - On a successful submit: `autoreload_policies` upserted active (install) or marked inactive (revoke).
- Session key: the API derives its address with the keeper's `deriveSessionKey(KEEPER_SESSION_SECRET, account,
  keyNonce)`; each install uses `keyNonce = previous + 1` and `permissionIdFor(account, keyNonce)`. The API host
  therefore holds the keeper secret. The on-chain AutoReloadPolicy is the guard whoever holds it.
- Browser check (`kind: 'autoreload'`): optional uninstall of the old permission id shown, then
  `installValidations` with vId `0x02 || permissionId || 0*16`, no hook, policy = compiled AutoReloadPolicy whose
  init decodes to (compiled escrow, the account's card, the floor/target/max/cap/expiry shown), signer = compiled
  SessionKeySigner; `grantAccess(vId, execute, true)`; one USDC `approve` whose spender is the escrow. The session
  key address itself cannot be checked by the browser (derived from the keeper secret).
- UI: Controls tab form, defaults floor $50, target $150, $150 per reload, $300 a day, 90 days; status (on/off,
  until, last decision). The Dashboard pill shows the real state.

## 2. Pay a Zelto user

- Number: while `NumberRegistry.numberOf(account) == 0`, every op the API builds also carries
  `register(randomSalt)` after its main calls (summary `register: true`, shown as "Also: get your Zelto number").
  `account.get` returns the number (read on chain), shown in the profile and on the Payments tab.
- API (`pay.*`): `lookup(number)` -> `{ number, account }` (Luhn checked, resolved on chain, not yourself);
  `build({ number, amount })` -> one USDC `transfer`, no fee, at most the balance. Freeze does not block payments.
- Browser check (`kind: 'pay'`): the number's check digit, then `resolve(number)` read directly from the chain RPC
  compiled into the bundle; refused unless the transfer goes to that account for the amount shown.
- `payments` table written by `ops.submit` when the transfer lands: from, to, number pair, amount, tx. History
  shows "Paid 1234 5678" to the sender and "Received from 8765 4321" to the recipient.

## 3. Statements

- API (`statements.*`): `list` -> UTC months with activity, newest first; `get({ month, format: 'csv' | 'pdf' })`
  -> `{ filename, mime, base64 }`.
- Lines: reloads (amount, fees), refunds, card spend and card refunds (izipay feed), cashback claimed, payments sent
  and received. Totals per category. No running balance (USDC arriving from outside Zelto is not tracked).
- PDF: A4, pdf-lib with the standard Helvetica font, built in the API; header with account number and short
  address, month, line table, totals, footer; a TESTNET banner when the API runs on a testnet. The never-say check
  runs on the statement template text.
- UI: Activity tab "Statements" list with CSV and PDF per month. The filtered CSV download stays.

## 4. Second passkey

- The WebAuthn validator stores one key per account, so a second passkey uses a second copy of the same validator
  runtime bytecode (deployed through the CREATE2 deployer with a fixed salt: same address on every chain),
  installed as a non-root validator with `execute` access (`installValidatorCall`). It is equal in power to the
  primary (self-calls reach every account function). Two passkeys in total.
- Sessions carry the credential id (`cid` claim) they signed in with; ops are built for that passkey's validator
  (non-root nonce key for the second). Sign-in with the second passkey checks its key in the copy's storage.
- API (`passkeys.*`): `list`; `addBuild({ credentialId, pubX, pubY })` (stored pending; one second passkey at most);
  `removeBuild` (the second only). On submit: pending -> active, or the row deleted.
- Browser check: `passkeyAdd` = one `installModule(1, compiled copy, hook 0, data = the key just created,
  selector execute)`; `passkeyRemove` = `uninstallValidation(0x01 || copy)`.
- UI: Controls tab lists passkeys (Primary / Added date / This device), "Add a passkey" uses the browser's own
  dialog (phone by QR, security key, password manager), "Remove".
- Later: promote the second passkey to primary (recovery after a lost device), guardian Safe, Google/Apple signer.

## Testing

- Unit (`packages/client`): each new kind accepted, and refused when tampered (other policy, other card, other
  rules, a hook, other payee, register to another contract, other validator, other key).
- Service tests: every new procedure; statements CSV/PDF totals (PDF parsed back).
- `bun run test:local:m8b` in CI: two accounts get numbers; A pays B by number, both see it; tampered payee refused
  before signing; auto-reload on, keeper tops up the mock card below the floor, rules changed, turned off; second
  passkey added, used to sign in and to sign an op, removed; statement CSV and PDF downloaded and checked.
- `bun run m8b:testnet`: the same on Robinhood testnet 46630 after the validator copy is deployed there.
