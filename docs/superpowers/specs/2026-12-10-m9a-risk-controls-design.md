# M9a: risk controls, chaos and admin-path tests (design)

Approved 2026-12-10. The spec's M9 is split: **M9a** (this) = the `risk` controls of backend.md §8 and the two tests
of §9; **M9b** = the status page and the provider B stub.

## Decisions (user)

- Screening lists: free ones, behind an interface a paid provider (Chainalysis, TRM, Elliptic) can plug into later.
- A hit on a deposit source puts a **reload hold** on the account (below). Any amount: holds are cleared by hand.
- Blocked countries until izipay sends its list: Cuba, Iran, North Korea, Syria, Russia, Belarus (`CU IR KP SY RU BY`,
  one config value). izipay's list is added on top when it arrives. Occupied regions cannot be told apart by country.
- After the first 7 days the escrow's own per-account daily cap applies; the spec gives no tier caps yet.

## What exists (read 2026-12-08)

- The filler already has a risk hook (`FillerConfig.risk`, filler.ts:161) that skips an order before the supplier
  call; production passes none.
- No deposit data: USDC `Transfer` is not indexed. No client IP in the tRPC context; nginx only appends
  `X-Forwarded-For`. No `risk_events` table. `accounts.created_at` is never read. No `capLeft` anywhere.
- No test enumerates contract functions; the filler tests cover supplier faults but no filler crash mid-step.

## Components

### `packages/risk` (new, pure, unit-tested)

- `Screener` interface: `check(addresses) → { address, source, label }[]`. `listScreener(db)` reads the
  `screen_list` table. A paid provider is another implementation.
- `updateOfac(fetch)`: downloads Treasury's `SDN.XML`, keeps every `Digital Currency Address - ETH` (and other
  EVM-format `0x` + 40 hex addresses) and replaces `source = 'ofac'` rows in one transaction. Removals are honoured
  (e.g. Tornado Cash, March 2025). A download or parse failure keeps the old list and logs it; zero addresses parsed
  counts as a failure.
- `services/risk/lists/exploits.json` (in the repo): `{ address, label, source_url }[]`, loaded as
  `source = 'exploits'`. It starts empty; addresses are added only with a public source.
- `velocity(account, now)`: new-account cap ($250 per UTC day while `now < created_at + 7 days`) minus today's
  reloads (`reload_orders` open or filled, UTC day); `null` after 7 days.
- `geo`: country of an IP from DB-IP's free *IP to Country Lite* MMDB (CC BY 4.0, monthly), read with the
  `maxmind` reader. `blocked(country)` against `RISK_BLOCKED_COUNTRIES` (default `CU,IR,KP,SY,RU,BY`). An IP the
  database cannot place is allowed.

### Data (Drizzle migration)

```
screen_list(address bytea pk, source text, label text, added_at timestamptz)
deposits(tx bytea, log_index int, account_id uuid, from_addr bytea, amount numeric(20,6), block bigint, at timestamptz,
         primary key(tx, log_index))                        -- projection, rebuildable
risk_events(id bigserial pk, account_id uuid null, kind text, detail jsonb, action text, at timestamptz)
risk_holds(account_id uuid pk, reason text, event_id bigint, created_at timestamptz, cleared_at timestamptz null,
           cleared_note text null)
accounts + last_country char(2) null, last_seen_at timestamptz null
```

`kind`: `deposit_hit`, `order_hit`, `velocity`, `geo`, `hold_set`, `hold_cleared`, `list_update`. `action`:
`hold`, `refused`, `skipped`, `allowed`, `cleared`.

### Deposits (indexer)

The indexer also reads the USDC contract's `Transfer` logs. The `deposits` projection keeps transfers whose `to`
is a Zelto account; when an account row is first created, its earlier transfers are projected from `chain_logs`, so
money received before registration is screened too.

### Screening job (worker)

- Daily: `updateOfac`, reload `exploits.json`, then rescreen every deposit sender (a new listing catches old money).
- Every 30 s: screen new `deposits` rows. A hit writes `risk_events(deposit_hit, hold)` and a `risk_holds` row.
  Zelto-to-Zelto payments are deposits too; their sender is a Zelto account and is screened the same way.

### Reload hold: where it is enforced

| Place | Hold | New-account cap | Country |
| --- | --- | --- | --- |
| `card.create` | refused | n/a | refused by request IP |
| `reload.quote` | `capLeft: 0`, `held: true` | `capLeft` | `blocked: true` |
| `reload.build` | refused | refused above `capLeft` | refused by request IP |
| `autoreload.build` | refused | n/a | refused by request IP |
| keeper | skips (logged) | amount capped by `capLeft` | skips if `last_country` is blocked |
| filler (risk hook) | skipped → refunds at the deadline | skipped above the cap (backstop) | n/a |

The hook also screens the order's account address itself. `capLeft` = min(escrow per-account day left, read from
`accountDayTotal`; new-account cap left).

Dashboard: a held account shows "Reloads are paused on this account. Contact Zelto support." where the reload
button was, and auto-reload shows paused; the USDC balance and sending are unchanged (the contracts are
permissionless). The reload screen shows "You can reload $X more today" from `capLeft`. A blocked country shows
"Card ordering and reloads aren't available in your region."

### Client IP

nginx adds `proxy_set_header X-Real-IP $remote_addr;`. The API reads `X-Real-IP` only when `TRUST_PROXY=1`
(set in compose; the app port is bound to 127.0.0.1), else the IP is unknown and the country check allows. Every
authenticated tRPC call updates `accounts.last_country` / `last_seen_at` (at most once a minute per account). The
dashboard footer credits DB-IP ("IP geolocation by DB-IP", linked) as the licence requires. The MMDB is downloaded
when the image is built (`bun run risk:geo-update`) and its month is logged at startup.

### Operator commands

`bun run risk -- holds` (open holds with their events), `risk -- clear <address> --note "…"`,
`risk -- hold <address> --note "…"`, `risk -- check <address>`. On the VPS through
`docker compose exec app bun run risk -- …`. Every command writes a `risk_events` row.

## Chaos test (spec §9)

`services/filler/src/chaos.test.ts`, in CI: 100 reloads in sequence, each with one fault drawn from a seeded
random source (seed printed, re-runnable):

- supplier: `500`, `429`, `timeout`, `partial`, `no-invoice`, `dup-webhook` (izipay mock faults);
- supplier killed mid-request: the mock's server stops during the top-up call and restarts with its state;
- webhooks lost (dead webhook URL);
- filler killed at a random step (`requesting`, `invoiced`, `paying`, `paid`, `completed`): the instance is
  dropped and a new one continues from the database.

After the clock passes the deadline and ticks settle, every order must be `filled` or `refunded` on the escrow,
never `open`; there is at most one top-up POST per order; and a card credited for a refunded order is always in
`review`. A failure prints the seed and the order's step history.

## Admin-path test (spec §9)

- `scripts/admin-paths.ts` (`bun run check:admin-paths`, CI) reads the Foundry artifacts of every deployed contract
  and lists every function that is not `view`/`pure`. Each must appear in `contracts/admin-paths.json` with its access
  (`anyone`, a role, `account` module) and what it can move (`nothing`, `to the order's account`, `to the immutable
  settlement`, `protocol funds only`, …) and a one-line reason. A function missing from the file, or listed but
  gone, fails the check. Test tokens are listed as testnet-only.
- `contracts/test/AdminPaths.t.sol`: an attacker is granted every role on every contract, with open orders, stakes
  and unclaimed cashback in place, and calls every privileged function with chosen arguments. Afterwards each open
  order ends at its account (refund) or at the immutable settlement (fill before the deadline, the only path), every
  stake is withdrawable only by its owner, and amounts owed to users by posted epochs stay payable.
- Manual review: the reviewed `admin-paths.json` is the record.

## Done when

- The chaos test (100 runs) and both admin-path checks pass in CI.
- Unit tests for `packages/risk`; API tests for each refusal above; filler and keeper tests for hold, cap and country.
- `bun run test:local:m9a` (Playwright, local stack): a deposit from a listed address holds the account and the
  dashboard says so; `risk -- clear` lifts it; a new account is refused a $300 reload and shown its cap; a request
  with a blocked-country IP is refused a card.
- Deployed; `bun run smoke:live` still passes (it issues a card and pays, and reloads nothing).

## Out of scope

Status page and provider B (M9b); a paid screening provider; tier caps; region-level (sub-country) blocking; screening
outgoing sends.
