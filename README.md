# Zelto Neobank ($ZELT)

A reloadable virtual card topped up from a USDC balance in a passkey smart account on Elysium (chain 99901), with weekly USDC cashback.

Testing runs on the Robinhood Chain testnet (46630), not the Elysium testnet (99801), which is too unreliable to build on.

Status: building. Nothing is live.

- Product overview: [docs/spec/overview.md](docs/spec/overview.md)
- Backend build spec and milestones M1–M10: [docs/spec/backend.md](docs/spec/backend.md)

`reference/spindle-main/` (git-ignored) is the earlier Spindle codebase, kept locally for reuse of patterns: card provider adapter, indexer, Merkle epochs, keeper lock, auth.

**Blocking unknown:** the card supplier's API surface (backend spec §2). No card code ships until it is answered.
