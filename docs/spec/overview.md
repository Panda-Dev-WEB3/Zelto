# ZELTO NEOBANK ($ZELT) · Overview

**One-liner:** A reloadable virtual card you top up from your Elysium balance whenever you want, in any amount, with USDC cashback on what you spend.

**Chain:** Elysium (chain 99901), Kinetiq's Layer 2 for Hyperliquid. Mainnet since 9 Nov 2026.
**Status:** Building. Nothing here is live yet.
**Name:** Zelto Neobank ($ZELT), X handle @zeltoneobank. Name locked 30 Nov 2026. A web search found no app or token by this name; handle, domain and ticker availability still to be checked before launch.

---

## 1. What Zelto is

Zelto is an everyday money app with one card that stays with you.

You get **one reloadable virtual card**. You top it up from the Zelto website or app whenever you like, in whatever amount you choose, and keep using the same card. When it runs low you reload it. There is no buying a new card every time and no throwaway card numbers.

Your money lives in a **USDC balance on Elysium**, in a smart account that you own with a passkey. Moving money onto the card is one tap, gas is sponsored, and every reload leaves a record on Elysium that anyone can check.

When you spend with the card, you get **cashback in USDC** back into your Zelto balance. It is paid every week, only out of fees Zelto has already collected.

| What you do | How it works |
|---|---|
| Open an account | Create a passkey on your phone or laptop. No ID upload in the app, no email needed |
| Add money | Send USDC to your Elysium address, bridge in from HyperEVM or other chains, or swap HYPE or kHYPE on Elysium |
| Get your card | One tap creates your virtual card. It is reloadable, so you keep it |
| Reload | Choose any amount from the website or app, at any time. The card updates within seconds of the reload order filling |
| Spend | Online, plus Apple Pay and Google Pay if the card program supports them for this BIN (to confirm) |
| Cashback | USDC every week, based on your card spend, claimable into your balance |
| Freeze | One tap freezes the card and stops all automatic reloads |

## 2. Why "reloadable" is the whole point

Most crypto cards with no ID upload are **one-shot gift-style cards**. You buy a card for a fixed amount, it arrives by email, you spend it down, and then you buy another one. Every purchase means a new card number, so subscriptions break, you leave small balances stranded, and each purchase feels like a voucher rather than an account.

Zelto works the other way round:

- **One card, kept.** The same card number for your subscriptions, your Apple Pay and your saved checkouts.
- **Load any amount, any time.** $20 before dinner or $2,000 before a trip, from the same screen.
- **Auto-reload (opt in).** "Keep $100 on my card." When the card drops below your floor, Zelto tops it back up from your balance, inside daily caps you signed.
- **Nothing stranded.** Leftover card balance stays on your card for the next purchase. It does not expire with a voucher.
- **A real account around the card.** Balance, history, statements, freeze, and cashback, all in one place.

## 3. Feature set (v1)

1. **Reloadable virtual card.** One card per account at launch. A second card ("subscriptions card") comes in v1.1 if the program allows more than one card per holder.
2. **Reload from website or app.** Any amount between the program minimum and the per-reload cap. Every reload passes through an on-chain escrow with two exits only: filled, or refunded to you automatically if not filled in time.
3. **Auto-reload rule.** You set a floor and a target ("when below $50, refill to $150"), plus a daily cap. A destination-locked session key runs it. Zelto can only ever send your money to your own card reload, never anywhere else.
4. **USDC cashback.** A flat base rate on eligible card spend, paid weekly in USDC on Elysium (rate set at launch; see §6).
5. **Balance in USDC on Elysium.** Passkey smart account, sponsored gas, 100 ms blocks.
6. **Top up from Hyperliquid.** Move USDC from HyperEVM onto Elysium, or swap HYPE and kHYPE on Elysium into USDC, in one flow.
7. **Statements.** A monthly statement of reloads, card spend (if the program sends a transaction feed), cashback and fees, exportable as CSV and PDF.
8. **One-tap freeze.** It freezes the card at the program and revokes every session key in one action.
9. **Pay a Zelto user.** Send USDC to another Zelto account by its short account number. Free, settles in about 0.3 s.

**Later, once Elysium's HyperCore upgrade is live:** a read-only view of your Hyperliquid account balance next to your Zelto balance. Kinetiq has said the upgrade comes in an ArbOS release "about four weeks after mainnet", but no dated source confirmed it was live at the time of writing. It is not in v1, and no public copy gives a date for it.

## 4. Why Elysium

- **Speed you can feel at the till.** About 100 ms blocks and a receipt in about 300 ms, so "reload, then pay" works in the checkout queue.
- **Cheap enough to sponsor.** Gas is paid in HYPE and is low enough that Zelto covers it for users through a paymaster. Users never need to hold HYPE.
- **Smart-account tooling is already on chain.** Kernel smart accounts, EntryPoints, Pimlico and Alchemy bundlers and paymasters, Safe, Permit2 and the standard CREATE2 deployers are available on 99901.
- **Close to the Hyperliquid money.** Elysium settles to HyperEVM, HYPE is the gas token, and kHYPE trades on Elysium. Hyperliquid users can reach their card without going to another ecosystem.
- **Room to stand out.** The Elysium ecosystem is weeks old. Zelto's goal is to be the card people on Elysium actually use day to day.

## 5. What it is not

- Not a bank. No interest, no deposit insurance, no loans in v1.
- Not custody of card money. **Once a reload fills, that amount sits on your card under the card issuer's program, off chain.** Zelto's contracts protect your money up to the moment of reload. After that, the card program's terms apply. Load what you plan to spend.
- Not a promise about the card program's rules. Limits, supported countries, refunds of unused card balance and phone-wallet support are set by the card program. Zelto shows them on the card terms screen, dated.

## 6. Money in and out (fees and cashback)

All numbers below are **example values for planning**. They get fixed once the card supplier's pricing is confirmed.

| Item | Example value | Notes |
|---|---|---|
| Account, transfers between Zelto users | Free | Gas sponsored |
| Reload fee | Supplier cost passed through (izipay: 3.1% + $1.77) plus 1.5% Zelto margin | The supplier part lands the exact amount on the card; only the margin funds cashback |
| Card issue | Free for the first card | Supplier may charge per card. Zelto absorbs it or passes it through, shown before you confirm |
| Cashback | 1.0% of eligible spend, in USDC | Paid weekly, only from fees already collected |
| Holder tier | Up to 2.0% cashback for $ZELT holders | A utility perk of holding the token. It is a cashback tier, never a share of revenue |

**How cashback is funded:** Zelto's fee income (the reload margin and any card-program revenue share) flows into a fee splitter. 80% funds the weekly cashback pool, 10% goes to the treasury, 5% to the $ZELT staking program (which unlocks tier perks only) and 5% is burned. If a week's cashback claims would exceed the pool, everyone's payout scales down pro rata and the screen says so. Cashback never comes out of user balances.

**Spend-based vs reload-based:** cashback on spend needs a per-transaction feed from the card program. If the supplier cannot send one, v1 pays cashback on reloads that are actually spent down. That is measured from the card balance the program reports at each reload, so a load-and-unload loop pays nothing.

## 7. $ZELT token

$ZELT gives access and utility inside Zelto:

- **Cashback tiers:** a higher cashback rate for accounts that hold or stake $ZELT.
- **Card perks:** a higher reload cap per day (within the program's limits), a second card, and, later, a metal card.
- **Fee discount** on reloads.

Token fee split: 80% cashback pool (the work), 10% treasury, 5% staking program (tier perks only), 5% burn. Deployed from a fresh deployer and controlled by a fresh multisig. $ZELT is not a claim on Zelto's revenue and its holders are not paid from fees.

## 8. Trust and honest limits

- **Your Elysium balance is yours.** The passkey smart account is non-custodial. No admin key can move it, and leaving never needs Zelto's permission.
- **Reload escrow.** USDC moves to an escrow with two exits: filled (released to settlement), or refunded in full to you after the timeout. No admin can redirect either exit. Per-reload and per-day caps are enforced in the contract.
- **`fill` is an operator's statement.** The contract proves where money can go. It cannot prove on chain that the card was loaded. Zelto publishes every fill with the card program's reference so you can match it.
- **Card program risk.** Cards with no ID check have been shut down by networks and sponsor banks before. SolCard (Jul 2025), UnCash (Feb 2026) and others show it. Zelto keeps card balances small by default, keeps a second program or BIN ready behind the same reload button, and publishes a "what happens if the card program stops" page before launch. Your Elysium balance is never affected by a card program change.
- **Elysium is a young chain.** It has a single sequencer, AnyTrust data availability and no published security reviews of the chain itself. Leaving through the canonical bridge to HyperEVM is slow. Sources disagree on how slow: about 24 hours per Kinetiq and Chainstack, and a challenge period of about 5.5 days per QuickNode. Use fast bridges for exits and keep balances modest.
- **Regions.** The card program sets where the card works. Zelto geofences card ordering where the program or local rules require. In the EU, anonymous cards of this kind issued in third countries face an acceptance ban under Regulation (EU) 2024/1624, Article 79(2), from July 2027. Check the article before relying on that date.

## 9. What we say / what we never say

**Say:** "reloadable virtual card", "load any amount, any time", "one card you keep", "cashback in USDC", "no ID upload in the app", "your balance stays in your own account until you reload".
**Never say:** "anonymous", "untraceable", "no-KYC card", "bank", "bank account", "savings", "deposit", "interest", "debit card" (unless the program's terms use it), "earn", "yield", "APY", "APR", "guaranteed", "partner", "official", "audited", "passive income", "prepaid", any launch date, any "first" without a dated same-day check.

## 10. Launch order

1. **Card supplier confirmation (blocking).** Reload API, per-card limits, refund of unused balance, transaction feed, phone wallets, deposit chain and asset, fees.
2. **Contracts on testnet (Robinhood Chain testnet 46630; Elysium testnet is not used).** Account factory, reload escrow, auto-reload module, cashback distributor, fee splitter.
3. **Closed beta.** 100 accounts, small reload caps, manual review of every fill.
4. **Public launch.** Cashback on, auto-reload on, statements on.
5. **v1.1.** Second card, physical or metal card if the supplier offers one, and the Hyperliquid balance view after the HyperCore upgrade is live.

## 11. Kill criteria

| Day | Test | If it fails |
|---|---|---|
| 14 | Any network or sponsor-bank action against the BIN | Switch to the backup program, pause card orders, publish status |
| 30 | Fewer than 400 cards issued, or fewer than 35% of card holders reloading at least twice | Cut the reload fee for a month and fix onboarding; stop paid marketing |
| 60 | Fewer than 1,200 active cards, or cashback pool under 0.5% effective for 3 weeks running | Re-price, or fold the card into a simpler top-up product |

---
*All fees, rates and caps are example values until the card supplier's terms are confirmed. Nothing in this document is live.*
