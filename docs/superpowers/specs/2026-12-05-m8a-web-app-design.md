# M8a: the dashboard on the real backend

Approved 2026-12-05. M8 is split: M8a (this) and M8b (auto-reload rules UI, pay-a-user, statements, HTTPS hosting,
Lighthouse >= 90, iOS/Android/desktop passkey matrix).

## Scope

Passkey onboarding and sign-in, balance and activity, card issue/details/freeze, reload and refund, cashback claim,
all from the existing React dashboard (`apps/web/src/dashboard`), against the real API, chain and (on testnet)
the izipay sandbox.

## Signing: server builds, browser checks, passkey signs

- The API builds the unsigned v0.7 UserOperation for the signed-in account (nonce, factory data on first use,
  Kernel `execute` call data, fixed gas limits as in `buildUserOp`) and stores it as a pending op (5 min).
- The browser recomputes the userOpHash itself (viem `getUserOperationHash`), decodes the Kernel call data and
  checks every call against what the screen shows, using contract addresses compiled into the bundle from
  `contracts/deployments/*.json` (not from the server). Only then does it call `navigator.credentials.get` with the
  hash as the challenge.
- Measured: the WebAuthn validator v0.0.3 signs the raw userOpHash, and the UserOp signature is exactly
  `abi.encode(authenticatorData, clientDataJSON, responseTypeLocation, r, s, usePrecompiled)`. The browser sends
  the raw assertion; the server encodes it, attaches it and submits through the bundler (SelfBundler on testnet).
- Zelto holds no key. A tampered op fails the browser check before any prompt.

## Onboarding and sign-in

- Create: `navigator.credentials.create` (ES256, resident key, user verification required). The browser sends the
  credential id and the P-256 public key (from `getPublicKey()` SPKI) to `account.register`, which derives the
  Kernel address exactly as `createPasskeyAccount` does and stores `credential id -> account` (an index only).
- Sign-in: one touch. `auth.passkeyBegin` returns a single-use nonce; a discoverable `credentials.get` signs it;
  `auth.passkeyFinish` checks the P-256 signature against the stored key, the rpId hash, origin, UP/UV flags and
  the nonce, and, if the account is deployed, that the key is still the account's WebAuthn validator key on chain.
  (Deviation from the first draft, which used the EIP-4361 + ERC-1271 route: that needs the account address
  before the prompt, i.e. two touches on a new device. The SIWE route stays for the Google/Apple signer.)
- Session: the 15-minute JWT from M4 plus `auth.refresh` (sliding, at most 12 h from sign-in).

## API (all bound to the session account)

`account.register`, `account.balance` (USDC on chain + card balance from the supplier), `account.history`
(reloads, refunds, fees, cashback claims, card transactions; incoming transfers come in M8b) ·
`card.create` (one per account; izipay needs an email: a per-account relay address), `card.get`,
`card.secrets` (fresh passkey step-up; PAN/CVV fetched live and encrypted to a non-extractable device ECDH key,
`no-store`, never logged), `card.freeze`, `card.unfreeze` · `reload.quote`, `reload.build`, `reload.status`,
`reload.refundBuild` · `cashback.claimBuild` (and claimable cashback is appended to any op built) ·
`ops.submit` (idempotent) · `faucet.mint` (testnet only, 100 tUSDC).

## Freeze (Zelto side; izipay has no freeze endpoint)

Freeze sets `accounts.frozen`; `reload.build` refuses; the filler skips orders of frozen accounts (they refund at
the deadline) and the keeper skips them; if auto-reload is installed, the revoke op goes through the same
build/check/sign path. The UI says the existing card balance can still be spent. Unfreeze clears the flag only.

## Front end

The dashboard keeps its look. `store.js` fixtures are replaced by an API adapter; an onboarding/sign-in screen
is added; `app.jsx` is split into per-view modules as each view is wired. Auto-reload rules, Pay and Statements
show "coming next" until M8b. The dev server proxies `/trpc` to the API (same origin, strict CSP kept).

## Time

Cashback windows and refund deadlines are judged by chain time, as the contracts do. `account.balance` returns `chainTime` (latest block), the dashboard uses it for "claimable" and "refundable", and `buildOp` selects claims by block time. The device clock is used only for session expiry. Found by the local e2e: after advancing the chain 25 h, the server's own clock still saw the epoch as inside its challenge window.

## Done when

- Unit tests for every procedure (authorization, idempotency, frozen refusals, refund deadline gate).
- `test:local:m8a` (CI): Playwright Chromium with a CDP virtual authenticator against the anvil clone, Postgres,
  izipay mock, API, filler, indexer and web: create passkey -> sign in -> issue card -> faucet -> reload $20 ->
  filled -> freeze -> reload refused -> unfreeze -> claim a posted cashback epoch -> balance up; a tampered op is
  refused before signing.
- A real passkey in desktop Chrome on localhost completes a reload (checked by the user).
- `m8a:testnet`: the same flow on Robinhood testnet 46630 (izipay sandbox as supplier).
