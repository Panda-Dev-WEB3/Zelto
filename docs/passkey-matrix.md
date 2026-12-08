# Passkey matrix (M8c)

Hosted testnet: https://zelto-bank.com/dashboard (Robinhood Chain testnet 46630, test USDC and test cards only).

Each row is one fresh browser profile (or a private window) on one device. "Create" makes a new account with the
device's passkey; "Faucet" is the first operation (it deploys the account, registers the Zelto number and signs with
the passkey); "Sign in" is after **Your account → Sign out**.

| Device / browser | Create | Faucet (signs) | Sign out → sign in | Notes | Tested by, date |
|---|---|---|---|---|---|
| Windows 11, Chrome 158 (CDP virtual passkey) | ✅ | ✅ | ✅ | `bun run smoke:live` plus a create, sign-out and sign-in run | Claude, 2026-12-06 |
| Windows 11, Playwright Chromium 159 (CDP virtual passkey) | ✅ | — | ✅ | | Claude, 2026-12-06 |
| Windows 11, Chrome + Windows Hello (real) | | | | | |
| Windows 11, Edge + Windows Hello (real) | | | | Edge isn't installed on the build machine | |
| macOS, Safari + iCloud Keychain | | | | | |
| macOS, Firefox | | | | | |
| iPhone, Safari (iCloud Keychain) | | | | | |
| Android, Chrome (Google Password Manager) | | | | | |
| Second passkey by phone QR | | | | Desktop: Controls → **Add a passkey** → choose "Use a phone or tablet", scan the QR with the phone; then sign out and sign in with the phone | |

## How to test one row

1. Open https://zelto-bank.com/dashboard. The **Testnet** banner is at the top.
2. **Create your account** → approve the passkey prompt (Face ID, Touch ID, fingerprint, Windows Hello or PIN).
3. **Payments → Add USDC → Get 100 test USDC** → approve. The toast says 100 test USDC were added and your Zelto
   number was created. The faucet works once a day per account.
4. **Your account → Sign out**, then **Sign in with a passkey** → pick the passkey you just made.
5. Note anything odd (prompt wording, a second prompt, a wrong device offered, an error text) in the Notes column.

What a failure looks like: an error under the button on the sign-in screen, a dialog that says the operation was
stopped, or no prompt at all. A screenshot and the device/OS/browser versions are enough to reproduce it.
