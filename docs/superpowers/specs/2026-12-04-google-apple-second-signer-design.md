# Google/Apple second signer (MetaMask Embedded Wallets)

Status: design approved by the user 2026-12-04. Account side implemented in M1b (`scripts/m1b-e2e.ts`); MetaMask SDK and UI come in M8.

## Why

The passkey account from M1 works, but it is the only key. Users who lose the device that holds it lose the account. Users who are used to "Sign in with Google" also find the passkey-only flow too crypto-shaped. A second key behind a familiar login fixes both, as long as Zelto still holds no key and no recovery power.

## Decisions

| Question | Decision |
|---|---|
| Provider | MetaMask Embedded Wallets (formerly Web3Auth). Engage is excluded for Zelto. |
| Key model | MetaMask's SSS SDK on the free tier (1,000 monthly active wallets, then paid). The key is split into shares and rebuilt in the user's browser at login. Threshold MPC (Core Kit, no rebuild) is Enterprise only and is not used. |
| Login source | The user's own Google or Apple account through MetaMask's own verifiers. **Never a Zelto custom JWT verifier**: if Zelto issued the login token, Zelto could rebuild users' keys, which breaks backend spec §3.1 ("Zelto holds no recovery power"). |
| Role on the account | **Fully equal to the passkey.** Either key can spend, change the account's keys, revoke session keys and recover the other. No guard hook. |
| Root (sudo) validator | Stays the WebAuthn passkey validator. Account addresses do not change. |
| When it is added | Optional: an onboarding step after the passkey is created ("Also sign in with Google or Apple"), or later in settings. |

## On-chain design

- **Validator:** ZeroDev ECDSA validator for Kernel ≥ 0.3.1, `0x845ADb2C711129d4f3966735eD98a9F09fC4cE57` (confirmed against `@zerodev/ecdsa-validator@5.4.9` constants; code present on 46630; Elysium 99901 unchecked). Added to `INFRA` and to the local code clone.
- **Install:** one UserOp signed with the passkey (root) that calls the account itself:
  1. `installValidations` with the validation id `0x01 ‖ ECDSA validator`, no hook (`address(1)`), and the MetaMask address as the validator's owner data.
  2. `grantAccess` for Kernel's `execute` selector, so the new key can sign ordinary calls.
  Explicit install rather than ZeroDev's in-line enable mode: one clear, testable transaction, and the second key is usable from its first operation. Exact Kernel ABI and nonce rules are checked against the deployed bytecode when implementing.
- **Using it:** UserOps signed by the second key carry Kernel's validator-mode nonce key for the ECDSA validator. The validator checks an ECDSA signature over the EIP-191 hash of the userOpHash.
- **Fully equal in practice:** the second key reaches every account function through `execute` self-calls (Kernel allows calls from the account itself), so it can install a new passkey, uninstall the old one, or change the root validator. This is the recovery path for a lost phone.
- **ERC-1271:** both keys can produce account signatures (Permit2 and similar) through Kernel's validator-prefixed signature format. To be confirmed in tests.

## Off-chain design

- `@zelto/account`: `createPasskeyAccount` keeps its signature. New helpers:
  - `installSecondSigner(account, ownerAddress)` builds the install calls.
  - `createSecondSignerAccount(client, signer, accountAddress)` returns a Kernel account object that signs with the ECDSA key, for the same address.
  - `listSigners(account)` reads which validators are installed.
- The MetaMask SDK and the login screens belong to M8 (web app). Until then, a local random key stands in for the MetaMask key in tests.
- Never put "MetaMask" next to Zelto branding in a way that implies a partnership; the spec's "never say" list still applies to all copy.

## Testing

`scripts/m1-e2e.ts` grows a second-signer part, in both the local clone and testnet modes:

1. Passkey account is deployed (existing M1 steps).
2. Passkey-signed UserOp installs the ECDSA validator for a fresh local key.
3. UserOp signed only by the ECDSA key sends tUSDC. Balances checked.
4. ECDSA-signed UserOp installs a second passkey (recovery path), then the new passkey sends tUSDC.
5. A UserOp signed by an unknown ECDSA key fails validation (negative test).

Unit tests cover the install calldata and nonce-key encoding.

## Risks accepted

- **Google or Apple account takeover means total loss.** With equal keys, whoever controls the user's Google/Apple login (plus MetaMask's other share factors) can move all funds and remove the passkey. The app must say this plainly when the user turns the option on, and recommend 2FA on that account.
- The key exists whole in the browser for a moment at login (SSS model).
- MetaMask's service and share nodes become a dependency for this login path. The passkey keeps working if they are down.
- Pricing beyond 1,000 monthly active wallets ($69/month entry, per third-party sources) needs confirming on MetaMask's pricing page before launch.

## Launch gates added

- ECDSA validator `0x845ADb…cE57` deployed on Elysium 99901.
- MetaMask Embedded login works on iOS Safari, Android Chrome and desktop (M8).
