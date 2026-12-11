# M9a Risk Controls Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Zelto screens USDC received by its accounts and the accounts behind reload orders against free sanctions
and exploit lists. A listed source puts a reload hold on the account. New accounts get a $250-a-day reload cap for
7 days, and card ordering and reloads are refused from blocked countries. The filler survives a 100-run seeded chaos
test, and every state-changing contract function is reviewed by a CI scan and a Foundry attacker test.

**Architecture:**
- A new pure library, `packages/risk` (`@zelto/risk`), holds: the `Screener` interface and the list screener, the
  OFAC and exploit list loaders, the velocity and cap maths, the DB-IP MMDB reader, and the hold and event helpers.
- A new workspace, `services/risk` (`@zelto/risk-ops`), runs the screening jobs and holds the filler and keeper hooks,
  the operator CLI and the geo download. The worker runs it.
- The indexer projects USDC `Transfer` logs into a rebuildable `deposits` table.
- The API reads the client IP from nginx's `X-Real-IP` (only with `TRUST_PROXY=1`) and enforces holds, caps and
  region in `card.create`, `reload.quote`, `reload.build` and `autoreload.build`.
- The dashboard shows the three fixed messages.

**Tech Stack:** Bun 1.4.2, Hono + tRPC 11, Drizzle 0.45.4 + Postgres 17, viem 2.58.8, `maxmind` (MMDB reader),
Foundry (solc 0.8.28, OZ 5.7, forge-std 1.17), Playwright 1.65.2 with CDP virtual authenticators, the izipay mock.

## Global Constraints

- Spec: `docs/superpowers/specs/2026-12-10-m9a-risk-controls-design.md` (approved 2026-12-10). Background: `docs/spec/backend.md` §4–§9.
- NEVER commit or push; the user says "Push it" when they want that. No `git add`/`git commit` in any step.
- The repo is public: no server IPs, users or hostnames beyond the public domain in any file; nothing from `private/`.
- Never print `.env` values (`ZELTO_TESTNET_RELAYER_KEY`, `API_BUNDLER_KEY`, `KEEPER_SESSION_SECRET`, `JWT_SECRET`).
- Copy follows the never-say list (`docs/spec/overview.md` §9; enforced on dashboard source by `apps/web/scripts/check.ts`): no "deposit", "bank", "partner", "official", "audited" in dashboard code or copy.
- Dashboard copy is verbatim: "Reloads are paused on this account. Contact Zelto support." / "You can reload $X more today" / "Card ordering and reloads aren't available in your region." / footer "IP geolocation by DB-IP" linked to `https://db-ip.com`.
- Tests never touch the network: fixture XML, fixture MMDB (`@zelto/risk/testing`), injected `fetch`, stubbed chain reads.
- DB-backed tests live under `services/` (the CI `typescript` job runs `bun test packages` without Postgres). Start the database first: Docker Desktop running, then `bun run db:up`.
- Write files with the editor/Write tool, LF line endings. Python text-mode writes produce CRLF and break biome.
- Addresses: `accounts.address` stays checksummed (repo convention). Every risk table stores lowercase `0x` text.
- Amounts in USDC base units (`bigint`, 6 decimals) in code, `numeric(20,6)` in the database.
- Every task ends green: its tests, `bun run lint`, `bun run typecheck`.

## Decisions where the design leaves room or the code disagrees

1. **Addresses are `text`, not `bytea`.** Every address and tx hash in the schema is text: checksummed in `accounts`,
   lowercase in the new risk tables. The design's `bytea` columns become lowercase `text`.
2. **`screen_list` primary key is `(address, source)`.** The design has `address` alone. With the pair, an address on
   both OFAC and the exploit file keeps both labels, and replacing one list never deletes the other's row.
3. **`deposits` gains `screened_at`** (null = not screened yet) and a foreign key to `accounts`. It joins
   `PROJECTION_TABLES`, so a reorg rebuild empties it. The rows are then screened again; a hit is recorded once per
   `(tx, logIndex)`, so this is harmless.
4. **No backfill on account creation.** The design projects earlier transfers "when an account row is first created".
   Account rows are inserted in five places (`auth.ts`, `webapp.ts` `account.register`, `filler/issue.ts`, the
   indexer's `accountId()`, tests), so no hook is added. Instead `syncDeposits()` runs at the start of every 30 s
   screening pass. It projects stored USDC transfers to accounts created in the last day, and the full set daily. Money
   received before registration is still screened, within 30 s.
5. **USDC `Approval` logs are filtered before the reorg comparison.** The indexer polls by address. Once the USDC
   address is added, non-`Transfer` logs (e.g. `Approval`) would be fetched every poll, never stored (decode returns
   null), and read as a reorg on every poll. A `wanted()` filter drops them first.
6. **USDC is not added to `ZELTO_EVENTS`/`ARTIFACT_NAMES`.** `scripts/check-abis.ts` compares those with Zelto's own
   artifacts. A separate `USDC_EVENTS` and an `INDEXED_EVENTS` union are used instead.
7. **Risk event kinds gain `check`.** It is used by `risk -- check`. Reading "Every command writes a `risk_events` row":
   `hold` → `hold_set/hold`, `clear` → `hold_cleared/cleared`, and `check` → `check/allowed|refused`. `holds` is
   read-only and writes nothing. A command that fails (unknown account, no open hold, bad usage) changes nothing and
   writes nothing.
8. **Which refusals are logged as events:**
   - Logged: region refusals (`geo/refused`), cap refusals in `reload.build` (`velocity/refused`), filler cap skips
     (`velocity/skipped`) and filler screening hits (`order_hit/hold`).
   - Not logged again: refusals because an account is already on hold. Its hold row and event already exist. The
     filler's `card_topups.note` and the keeper's `autoreload_runs` record those skips.
9. **`exploits.json` lives in the new `services/risk` workspace**, matching the design's path `services/risk/lists/`.
   That directory did not exist before.
10. **The web-app procedures (`authedSvc`) update `last_country`/`last_seen_at`.** The design says "every
    authenticated tRPC call". The plain-`authed` procedures have no services, and so no geo reader. Every dashboard
    call is `authedSvc`.
11. **The new-account window and the UTC day are judged by chain time in the API** (`chainTime()`, as for refunds).
    The keeper uses its clock, and the filler uses the order's block time.
12. **`webAuthnValidator2` has no artifact.** It is a copy of ZeroDev's WebAuthn validator, deployed by
    `deploy:validator2`. It is listed under `external` in `admin-paths.json`.
    **`UniswapV2Adapter` is in `contracts/src` but not deployed** on testnet; it is listed with `"deployment": null`.
13. **Filler gap found by the chaos test:** if the filler dies after the fill transaction lands but before it records
    it, `fill()` sends again, reverts forever, and the step stays `completed`. `fill()` now records an order the
    chain already shows filled.
14. **Existing transfers are not backfilled on deploy.** The indexer cursor is past them, and testnet money has no
    value. Mainnet starts with M9a in place.
15. **New env vars go in `deploy/compose.yml`, not the server `.env`.** `deploy:vps --setup` keeps an existing `.env`.
    The vars are `TRUST_PROXY`, `RISK_BLOCKED_COUNTRIES`, and `RISK_GEO_DB` (set in the Dockerfile).
16. **The chaos test is seeded but not bit-for-bit deterministic.** The seed fixes the fault, kill point and amount of
    every run. Timeouts and the supplier restart race real sockets, but the invariants hold either way.

## File Structure

| File | Responsibility |
| --- | --- |
| `packages/db/src/schema.ts` | `screen_list`, `deposits`, `risk_events`, `risk_holds`, `accounts.last_country/last_seen_at`, `RISK_KINDS`, `RISK_ACTIONS`, `deposits` in `PROJECTION_TABLES` |
| `packages/db/src/index.ts` | `DbOrTx` type (a database or an open transaction) |
| `packages/db/src/testing.ts` | `reset()` also truncates the four new tables |
| `packages/db/drizzle/0008_m9a_risk.sql` (generated) | Migration |
| `packages/risk/` (new, `@zelto/risk`) | `lists.ts` (SDN XML + exploits parsing), `screen.ts` (`Screener`, `listScreener`, `updateOfac`, `loadExploits`), `velocity.ts` (`velocityLeft`, `capLeft`, escrow reads), `geo.ts` (MMDB reader, blocked countries), `holds.ts` (events, holds), `testing/mmdb.ts` (fixture MMDB writer) |
| `services/risk/` (new, `@zelto/risk-ops`) | `jobs.ts` (deposit sync, screening, daily lists, loop), `hook.ts` (filler and keeper hooks), `cli.ts` (`bun run risk`), `geo-update.ts` (`bun run risk:geo-update`), `lists/exploits.json` |
| `packages/chain/src/events.ts` | `USDC_EVENTS`, `INDEXED_EVENTS`, `IndexedContract` |
| `services/indexer/src/{decode,indexer,project}.ts` | USDC `Transfer` → `deposits`; `wanted()` filter |
| `services/filler/src/filler.ts` | `fill()` records a fill already on chain |
| `services/filler/src/chaos.test.ts` (new) | 100-run seeded chaos test |
| `services/keeper/src/keeper.ts` | `KeeperRisk`: hold, region, `capLeft` cap |
| `services/worker/src/main.ts` | Wires screening, the filler hook and the keeper risk |
| `services/api/src/risk.ts` (new) | Client IP, region, hold and cap checks, `touchSeen`, messages |
| `services/api/src/{trpc,app,main,webapp,web-autoreload,index}.ts` | Context IP, `TRUST_PROXY`, geo at startup, enforcement |
| `apps/web/src/dashboard/{model.js,views.jsx,dialog.jsx,app.jsx}` | Paused / region / cap copy, DB-IP credit |
| `apps/web/scripts/{dashboard-check.mjs,serve.ts}` | Model checks; dev proxy forwards `x-real-ip` |
| `scripts/lib/admin-paths.ts`, `scripts/admin-paths.ts` (new) | Admin-path scan (`bun run check:admin-paths`) |
| `contracts/admin-paths.json` (new) | The reviewed record: access, what it moves, reason, per function |
| `contracts/test/AdminPaths.t.sol` (new) | Attacker holding every role cannot take user funds |
| `scripts/m9a-e2e.ts` (new), `scripts/lib/web-stack.ts` | `bun run test:local:m9a` |
| `.github/workflows/ci.yml` | Admin-path check (contracts job), M9a e2e (e2e-local job) |
| `deploy/{Dockerfile,compose.yml,nginx/zelto-bank.com.conf}`, `.gitignore` | MMDB at build, `TRUST_PROXY`, `X-Real-IP`, `/data/` ignored |
| `package.json` | Scripts `risk`, `risk:geo-update`, `check:admin-paths`, `test:local:m9a`; workspace deps |
| `README.md`, `docs/spec/backend.md` | Docs |

## Tasks

### Task 1: Schema, migration and test reset

**Files:**
- Modify: `packages/db/src/schema.ts` (lines 66-74 `accounts`; line 313 `PROJECTION_TABLES`; append after line 406)
- Modify: `packages/db/src/index.ts` (lines 1-8)
- Modify: `packages/db/src/testing.ts` (line 42)
- Create: `packages/db/drizzle/0008_m9a_risk.sql` (generated), `services/risk/package.json`, `services/risk/src/schema.test.ts`

**Interfaces:**
- Consumes: nothing new.
- Produces:
  - Tables: `screenList`, `deposits`, `riskEvents`, `riskHolds`.
  - New columns: `accounts.lastCountry: string | null`, `accounts.lastSeenAt: Date | null`.
  - Constants: `RISK_KINDS`, `RISK_ACTIONS`.
  - Type: `DbOrTx = PgDatabase<PostgresJsQueryResultHKT, typeof schema>`.
  - `deposits` is included in `PROJECTION_TABLES`.

- [ ] **Step 1: Create the `services/risk` workspace and the failing schema test**

`services/risk/package.json`:

```json
{
  "name": "@zelto/risk-ops",
  "private": true,
  "type": "module",
  "exports": {
    ".": "./src/index.ts"
  },
  "dependencies": {
    "@zelto/db": "workspace:*",
    "drizzle-orm": "0.45.4",
    "viem": "2.58.8"
  }
}
```

`services/risk/src/schema.test.ts`:

```ts
import { afterAll, beforeAll, beforeEach, expect, test } from 'bun:test';
import { accounts, deposits, PROJECTION_TABLES, riskEvents, riskHolds, screenList } from '@zelto/db';
import { testDb } from '@zelto/db/testing';
import { sql } from 'drizzle-orm';
import { getAddress } from 'viem';

let db: Awaited<ReturnType<typeof testDb>>;
beforeAll(async () => {
  db = await testDb();
});
afterAll(async () => {
  await db.close();
});
beforeEach(async () => {
  await db.reset();
});

const LISTED = `0x${'ab'.repeat(20)}`;

test('M9a tables exist; deposits is a projection; reset empties them all', async () => {
  const [a] = await db.db
    .insert(accounts)
    .values({ address: getAddress(`0x${'a1'.repeat(20)}`), lastCountry: 'US', lastSeenAt: new Date() })
    .returning();
  const accountId = a?.id as string;
  await db.db.insert(screenList).values([
    { address: LISTED, source: 'ofac', label: 'OFAC SDN: TEST' },
    { address: LISTED, source: 'exploits', label: 'Test exploit' },
  ]);
  await db.db.insert(deposits).values({
    tx: '0x01',
    logIndex: 0,
    accountId,
    fromAddr: LISTED,
    amount: '5.000000',
    block: 1n,
    at: new Date(),
  });
  const [e] = await db.db
    .insert(riskEvents)
    .values({ accountId, kind: 'deposit_hit', action: 'hold', detail: { tx: '0x01', logIndex: 0 } })
    .returning();
  await db.db.insert(riskHolds).values({ accountId, reason: 'test', eventId: e?.id });
  expect(await db.db.select().from(screenList)).toHaveLength(2);
  expect((await db.db.select().from(deposits))[0]?.screenedAt).toBeNull();

  await db.db.execute(sql`truncate ${PROJECTION_TABLES}`);
  expect(await db.db.select().from(deposits)).toHaveLength(0);
  expect(await db.db.select().from(riskHolds)).toHaveLength(1); // holds are not a projection

  await db.reset();
  expect(await db.db.select().from(screenList)).toHaveLength(0);
  expect(await db.db.select().from(riskEvents)).toHaveLength(0);
  expect(await db.db.select().from(riskHolds)).toHaveLength(0);
});
```

- [ ] **Step 2: Run it and see it fail**

Run: `bun install && bun test services/risk`
Expected: FAIL with a TypeScript/import error: `screenList` (and `deposits`, `riskEvents`, `riskHolds`) are not exported by `@zelto/db`.

- [ ] **Step 3: Implement the schema**

In `packages/db/src/schema.ts`, change the `accounts` table (lines 66-74) to:

```ts
export const accounts = pgTable('accounts', {
  id: uuid('id').primaryKey().defaultRandom(),
  address: text('address').notNull().unique(),
  number: char('number', { length: 8 }).unique(),
  devicePubkey: bytea('device_pubkey'),
  tier: smallint('tier').notNull().default(0),
  frozen: boolean('frozen').notNull().default(false),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  /** Country of the last authenticated web-app call (ISO 3166-1 alpha-2), for the keeper's region check (M9a). */
  lastCountry: char('last_country', { length: 2 }),
  lastSeenAt: timestamp('last_seen_at', { withTimezone: true }),
});
```

Change line 313 to:

```ts
export const PROJECTION_TABLES = sql`fees, reload_orders, cashback_claims, cashback_epochs, stakes, deposits`;
```

Append at the end of the file:

```ts
// ------------------------------------------------------------------ risk controls (M9a, backend spec §8)

export const RISK_KINDS = [
  'deposit_hit', // USDC received from a listed address
  'order_hit', // a reload order's own account address is listed
  'velocity', // over the new-account or escrow day cap
  'geo', // request from a blocked country
  'hold_set', // operator put a hold
  'hold_cleared', // operator cleared a hold
  'list_update', // OFAC / exploit list refreshed (or kept after a failure)
  'check', // operator looked an address up
] as const;
export const RISK_ACTIONS = ['hold', 'refused', 'skipped', 'allowed', 'cleared'] as const;

/** Screening lists: lowercase 0x addresses, one row per (address, list). */
export const screenList = pgTable(
  'screen_list',
  {
    address: text('address').notNull(),
    source: text('source').notNull(), // 'ofac' | 'exploits' | a paid provider later
    label: text('label').notNull(),
    addedAt: timestamp('added_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [primaryKey({ columns: [t.address, t.source] })],
);

/** USDC received by Zelto accounts: projection of USDC Transfer logs (rebuildable). screened_at null = not yet. */
export const deposits = pgTable(
  'deposits',
  {
    tx: text('tx').notNull(),
    logIndex: integer('log_index').notNull(),
    accountId: uuid('account_id')
      .notNull()
      .references(() => accounts.id),
    fromAddr: text('from_addr').notNull(),
    amount: usdc('amount').notNull(),
    block: bigint('block', { mode: 'bigint' }).notNull(),
    at: timestamp('at', { withTimezone: true }).notNull(),
    screenedAt: timestamp('screened_at', { withTimezone: true }),
  },
  (t) => [
    primaryKey({ columns: [t.tx, t.logIndex] }),
    index('deposits_from_idx').on(t.fromAddr),
    index('deposits_unscreened_idx').on(t.screenedAt),
  ],
);

/** Every risk decision worth keeping: hits, refusals, holds, list updates, operator checks. */
export const riskEvents = pgTable(
  'risk_events',
  {
    id: bigserial('id', { mode: 'bigint' }).primaryKey(),
    accountId: uuid('account_id').references(() => accounts.id),
    kind: text('kind', { enum: RISK_KINDS }).notNull(),
    detail: jsonb('detail').notNull(),
    action: text('action', { enum: RISK_ACTIONS }).notNull(),
    at: timestamp('at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index('risk_events_account_idx').on(t.accountId, t.at)],
);

/** Reload holds: one row per account; cleared_at set = lifted (by an operator only). */
export const riskHolds = pgTable('risk_holds', {
  accountId: uuid('account_id')
    .primaryKey()
    .references(() => accounts.id),
  reason: text('reason').notNull(),
  eventId: bigint('event_id', { mode: 'bigint' }).references(() => riskEvents.id),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  clearedAt: timestamp('cleared_at', { withTimezone: true }),
  clearedNote: text('cleared_note'),
});
```

Replace lines 1-8 of `packages/db/src/index.ts` with:

```ts
import type { PgDatabase } from 'drizzle-orm/pg-core';
import { drizzle, type PostgresJsDatabase, type PostgresJsQueryResultHKT } from 'drizzle-orm/postgres-js';
import postgres from 'postgres';
import * as schema from './schema';

export * from './schema';
export { schema };

export type Db = PostgresJsDatabase<typeof schema>;
/** A database or an open transaction: for helpers that must work inside either. */
export type DbOrTx = PgDatabase<PostgresJsQueryResultHKT, typeof schema>;
```

In `packages/db/src/testing.ts` line 42, put the new tables in front of the truncate list:

```ts
      sql`truncate risk_holds, risk_events, deposits, screen_list, payments, pending_ops, passkey_challenges, passkeys, chain_logs, indexer_state, cashback_leaves, cashback_runs, card_txns, autoreload_runs, autoreload_policies, card_topups, provider_events, cards, fees, reload_orders, cashback_claims, cashback_epochs, stakes, auth_challenges, accounts`,
```

Generate the migration:

Run: `bun run --cwd packages/db generate --name m9a_risk`
Expected: it writes `packages/db/drizzle/0008_m9a_risk.sql` and `meta/0008_snapshot.json`. Read the SQL: it creates
`screen_list`, `deposits`, `risk_events` and `risk_holds` with their keys and indexes, and adds
`accounts.last_country` and `last_seen_at`. Nothing else may change. If it does, the schema edit is wrong.

- [ ] **Step 4: Run the test again**

Run: `bun test services/risk`
Expected: PASS (1 test). `testDb()` migrates `zelto_test` on first use.

- [ ] **Step 5: Check**

Run: `bun test services/indexer services/filler && bun run lint && bun run typecheck`
Expected: all green. Existing indexer reorg tests still pass with `deposits` in `PROJECTION_TABLES`.

### Task 2: `packages/risk`: lists, screener, velocity, geo, holds

**Files:**
- Create: `packages/risk/package.json`, `packages/risk/src/{index,lists,screen,velocity,geo,holds}.ts`, `packages/risk/src/testing/mmdb.ts`, `packages/risk/src/risk.test.ts`, `services/risk/src/risk-db.test.ts`
- Modify: `services/risk/package.json` (dependencies)

**Interfaces:**
- Consumes: `Db`, `DbOrTx`, `accounts`, `reloadOrders`, `screenList`, `riskEvents`, `riskHolds`, `RISK_KINDS`, `RISK_ACTIONS` (Task 1).
- Produces (all exported from `@zelto/risk`):
  - `type Fetch = (url: string, init?: RequestInit) => Promise<Response>`
  - `type ListEntry = { address: string; label: string }`
  - `type ExploitEntry = { address: string; label: string; source_url: string }`
  - `normalizeAddress(a: string): string | null`
  - `parseSdnXml(xml: string): ListEntry[]`
  - `parseExploits(json: unknown): ExploitEntry[]`
  - `OFAC_SDN_URL`
  - `type ScreenHit = { address: string; source: string; label: string }`
  - `interface Screener { check(addresses: readonly string[]): Promise<ScreenHit[]> }`
  - `listScreener(db: DbOrTx): Screener`
  - `replaceList(db: Db, source: string, entries: ListEntry[]): Promise<{ count: number; added: number; removed: number }>`
  - `type ListUpdate = { ok: true; count: number; added: number; removed: number } | { ok: false; error: string }`
  - `updateOfac(db: Db, fetchFn?: Fetch, url?: string): Promise<ListUpdate>`
  - `loadExploits(db: Db, entries: ExploitEntry[]): Promise<{ count: number; added: number; removed: number }>`
  - `NEW_ACCOUNT_DAY_CAP = 250_000_000n`, `NEW_ACCOUNT_DAYS = 7`
  - `utcDayStart(at: Date): Date`, `escrowDay(at: Date): bigint`
  - `newAccountLeft(createdAt: Date, at: Date, usedToday: bigint): bigint | null`
  - `velocityLeft(db: DbOrTx, account: { id: string; createdAt: Date }, at: Date): Promise<bigint | null>`
  - `type EscrowReads = { perAccountDay(): Promise<bigint>; accountDayTotal(account: Address, day: bigint): Promise<bigint> }`
  - `viemEscrowReads(client: PublicClient<Transport, Chain>, escrow: Address): EscrowReads`
  - `capLeftOf(escrowLeft: bigint, velocity: bigint | null): bigint`
  - `type CapAccount = { id: string; address: string; createdAt: Date }`
  - `capLeft(deps: { db: DbOrTx; escrow: EscrowReads }, account: CapAccount, at: Date): Promise<bigint>`
  - `formatUsd(units: bigint): string`
  - `DEFAULT_BLOCKED = 'CU,IR,KP,SY,RU,BY'`
  - `type Geo = { country: (ip: string | null) => string | null; builtAt: Date }`
  - `geoFromBuffer(buf: Buffer): Geo`, `openGeo(path: string): Promise<Geo>`
  - `parseBlocked(v?: string): ReadonlySet<string>`
  - `isBlocked(blocked: ReadonlySet<string>, country: string | null): boolean`
  - `type RiskKind`, `type RiskAction`
  - `logEvent(db: DbOrTx, e: { accountId?: string | null; kind: RiskKind; action: RiskAction; detail?: Record<string, unknown> }): Promise<bigint>`
  - `setHold(db: DbOrTx, h: { accountId: string; reason: string; eventId: bigint }): Promise<boolean>`
  - `clearHold(db: DbOrTx, c: { accountId: string; note: string; at?: Date }): Promise<boolean>`
  - `isHeld(db: DbOrTx, accountId: string): Promise<boolean>`
  - `openHolds(db: DbOrTx): Promise<{ address: string; accountId: string; reason: string; since: Date; eventId: bigint | null }[]>`
- Produces (exported from `@zelto/risk/testing`): `type CountryRange = { cidr: string; country: string }` and `countryMmdb(ranges: CountryRange[], buildEpoch?: number): Buffer`.

- [ ] **Step 1: Create the package and install `maxmind`**

`packages/risk/package.json`:

```json
{
  "name": "@zelto/risk",
  "private": true,
  "type": "module",
  "exports": {
    ".": "./src/index.ts",
    "./testing": "./src/testing/mmdb.ts"
  },
  "dependencies": {
    "@zelto/db": "workspace:*",
    "drizzle-orm": "0.45.4",
    "viem": "2.58.8"
  }
}
```

Run: `cd packages/risk && bun add --exact maxmind && cd ../..`
Expected:
- `maxmind` is added to `packages/risk/package.json` `dependencies` as an exact version, and `bun.lock` is updated.
- `bunfig.toml`'s `minimumReleaseAge` (3 days) can make bun pick an older release. That is fine.
- It must go under `dependencies`, not `devDependencies`: the image runs `bun install --production`.

Add `"@zelto/risk": "workspace:*"` to `services/risk/package.json` `dependencies` and run `bun install`.

- [ ] **Step 2: Write the failing pure tests**

`packages/risk/src/risk.test.ts`:

```ts
import { describe, expect, test } from 'bun:test';
import {
  capLeftOf,
  DEFAULT_BLOCKED,
  escrowDay,
  formatUsd,
  geoFromBuffer,
  isBlocked,
  NEW_ACCOUNT_DAY_CAP,
  newAccountLeft,
  normalizeAddress,
  parseBlocked,
  parseExploits,
  parseSdnXml,
} from './index';
import { countryMmdb } from './testing/mmdb';

const A = `0x${'ab'.repeat(20)}`;
const B = `0x${'00'.repeat(19)}aa`;

const SDN = `<?xml version="1.0" standalone="yes"?>
<sdnList xmlns="https://tempuri.org/sdnList.xsd">
  <publshInformation><Publish_Date>12/09/2026</Publish_Date><Record_Count>2</Record_Count></publshInformation>
  <sdnEntry>
    <uid>1001</uid><lastName>EXAMPLE MIXER</lastName><sdnType>Entity</sdnType>
    <idList>
      <id><uid>9001</uid><idType>Digital Currency Address - ETH</idType><idNumber>0x${'AB'.repeat(20)}</idNumber></id>
      <id><uid>9002</uid><idType>Digital Currency Address - XBT</idType><idNumber>bc1qexampleexample</idNumber></id>
      <id><uid>9003</uid><idType>Digital Currency Address - USDT</idType><idNumber>${B}</idNumber></id>
      <id><uid>9004</uid><idType>Digital Currency Address - TRX</idType><idNumber>TXexampleTron0000000000000000000</idNumber></id>
      <id><uid>9005</uid><idType>Passport</idType><idNumber>0x${'11'.repeat(20)}</idNumber></id>
    </idList>
  </sdnEntry>
  <sdnEntry>
    <uid>1002</uid><lastName>SMITH &amp; CO</lastName>
    <idList><id><uid>9006</uid><idType>Digital Currency Address - ETH</idType><idNumber>${A}</idNumber></id></idList>
  </sdnEntry>
</sdnList>`;

describe('lists', () => {
  test('SDN XML: every 0x+40-hex digital currency address, lowercased, once', () => {
    expect(parseSdnXml(SDN)).toEqual([
      { address: A, label: 'OFAC SDN: EXAMPLE MIXER (Digital Currency Address - ETH)' },
      { address: B, label: 'OFAC SDN: EXAMPLE MIXER (Digital Currency Address - USDT)' },
    ]);
    expect(parseSdnXml('<html>maintenance</html>')).toEqual([]);
  });

  test('exploits.json entries need an address, a label and an https source', () => {
    expect(parseExploits([{ address: A.toUpperCase().replace('0X', '0x'), label: 'Hack', source_url: 'https://example.org/pm' }])).toEqual([
      { address: A, label: 'Hack', source_url: 'https://example.org/pm' },
    ]);
    expect(parseExploits([])).toEqual([]);
    expect(() => parseExploits({})).toThrow('exploits.json must be an array');
    expect(() => parseExploits([{ address: '0x12', label: 'x', source_url: 'https://e.org' }])).toThrow(/entry 0/);
    expect(() => parseExploits([{ address: A, label: 'x', source_url: 'http://e.org' }])).toThrow(/entry 0/);
    expect(normalizeAddress(` ${A.toUpperCase().replace('0X', '0x')} `)).toBe(A);
    expect(normalizeAddress('nope')).toBeNull();
  });
});

describe('geo', () => {
  const geo = geoFromBuffer(
    countryMmdb([
      { cidr: '203.0.113.0/24', country: 'IR' },
      { cidr: '198.51.100.0/24', country: 'US' },
    ]),
  );
  test('country of an IP from the MMDB; unknown or unplaceable IPs are null', () => {
    expect(geo.country('203.0.113.7')).toBe('IR');
    expect(geo.country('198.51.100.200')).toBe('US');
    expect(geo.country('192.0.2.1')).toBeNull();
    expect(geo.country('::1')).toBeNull(); // IPv6 against an IPv4 database
    expect(geo.country('not an ip')).toBeNull();
    expect(geo.country(null)).toBeNull();
    expect(geo.builtAt.toISOString().slice(0, 7)).toBe('2026-12');
  });
  test('blocked countries: default list, overrides, unknown allowed', () => {
    expect([...parseBlocked()].sort()).toEqual(['BY', 'CU', 'IR', 'KP', 'RU', 'SY']);
    expect(DEFAULT_BLOCKED).toBe('CU,IR,KP,SY,RU,BY');
    const set = parseBlocked(' ir, us ,, ');
    expect([...set].sort()).toEqual(['IR', 'US']);
    expect(isBlocked(set, 'IR')).toBe(true);
    expect(isBlocked(set, 'FR')).toBe(false);
    expect(isBlocked(set, null)).toBe(false);
  });
});

describe('caps', () => {
  const created = new Date('2026-12-08T09:00:00Z');
  test('new-account cap: $250 minus today for 7 days, then none', () => {
    expect(newAccountLeft(created, new Date('2026-12-10T12:00:00Z'), 100_000_000n)).toBe(NEW_ACCOUNT_DAY_CAP - 100_000_000n);
    expect(newAccountLeft(created, new Date('2026-12-10T12:00:00Z'), 300_000_000n)).toBe(-50_000_000n);
    expect(newAccountLeft(created, new Date('2026-12-15T08:59:59Z'), 0n)).toBe(NEW_ACCOUNT_DAY_CAP);
    expect(newAccountLeft(created, new Date('2026-12-15T09:00:00Z'), 0n)).toBeNull();
  });
  test('capLeft = min(escrow day left, new-account left), never below zero', () => {
    expect(capLeftOf(1_000_000_000n, 250_000_000n)).toBe(250_000_000n);
    expect(capLeftOf(100_000_000n, 250_000_000n)).toBe(100_000_000n);
    expect(capLeftOf(100_000_000n, null)).toBe(100_000_000n);
    expect(capLeftOf(-5n, null)).toBe(0n);
    expect(capLeftOf(100_000_000n, -1n)).toBe(0n);
  });
  test('escrow day and dollar formatting', () => {
    expect(escrowDay(new Date('1970-01-02T00:00:00Z'))).toBe(1n);
    expect(formatUsd(250_000_000n)).toBe('250.00');
    expect(formatUsd(1_234_567n)).toBe('1.23');
    expect(formatUsd(0n)).toBe('0.00');
  });
});
```

`services/risk/src/risk-db.test.ts`:

```ts
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { accounts, reloadOrders, riskEvents, riskHolds, screenList } from '@zelto/db';
import { testDb } from '@zelto/db/testing';
import {
  capLeft,
  clearHold,
  type Fetch,
  isHeld,
  listScreener,
  loadExploits,
  logEvent,
  NEW_ACCOUNT_DAY_CAP,
  openHolds,
  setHold,
  updateOfac,
  velocityLeft,
} from '@zelto/risk';
import { asc } from 'drizzle-orm';
import { getAddress, keccak256, toHex } from 'viem';

export const LISTED = `0x${'ab'.repeat(20)}`;
export const CLEAN = `0x${'cd'.repeat(20)}`;
export const ALICE = getAddress(`0x${'a1'.repeat(20)}`);
export const sdn = (addrs: string[]) =>
  `<?xml version="1.0"?><sdnList><sdnEntry><uid>1</uid><lastName>TEST ENTITY</lastName><idList>${addrs
    .map((a, i) => `<id><uid>${i}</uid><idType>Digital Currency Address - ETH</idType><idNumber>${a}</idNumber></id>`)
    .join('')}</idList></sdnEntry></sdnList>`;
export const serve =
  (body: string, status = 200): Fetch =>
  async () =>
    new Response(body, { status });

let db: Awaited<ReturnType<typeof testDb>>;
beforeAll(async () => {
  db = await testDb();
});
afterAll(async () => {
  await db.close();
});
beforeEach(async () => {
  await db.reset();
});

const account = async (address: string = ALICE, createdAt = new Date()) => {
  const [a] = await db.db.insert(accounts).values({ address, createdAt }).returning();
  return a as typeof accounts.$inferSelect;
};
let nextOrder = 1n;
const order = async (accountId: string, amount: string, status: 'open' | 'filled' | 'refunded', createdAt: Date) => {
  const id = nextOrder++;
  await db.db.insert(reloadOrders).values({
    id,
    accountId,
    cardRef: '0x01',
    amount,
    cost: '0',
    fee: '0',
    status,
    openedTx: keccak256(toHex(`order-${id}`)),
    openedBlock: 1n,
    deadline: new Date(createdAt.getTime() + 900_000),
    createdAt,
  });
  return { id, accountId, amount, createdAt };
};

describe('screening lists', () => {
  test('updateOfac replaces the ofac rows, honours removals; a failure or an empty parse keeps the list', async () => {
    expect(await updateOfac(db.db, serve(sdn([LISTED, CLEAN])))).toEqual({ ok: true, count: 2, added: 2, removed: 0 });
    expect(await updateOfac(db.db, serve(sdn([LISTED])))).toEqual({ ok: true, count: 1, added: 0, removed: 1 });
    expect((await updateOfac(db.db, serve('down', 503))).ok).toBe(false);
    expect((await updateOfac(db.db, serve(sdn([])))).ok).toBe(false);
    expect((await db.db.select().from(screenList)).map((r) => r.address)).toEqual([LISTED]);
    const events = await db.db.select().from(riskEvents).orderBy(asc(riskEvents.id));
    expect(events.map((e) => `${e.kind}:${e.action}`)).toEqual([
      'list_update:allowed',
      'list_update:allowed',
      'list_update:skipped',
      'list_update:skipped',
    ]);
    const screener = listScreener(db.db);
    expect(await screener.check([LISTED.toUpperCase().replace('0X', '0x'), CLEAN, 'nonsense'])).toEqual([
      { address: LISTED, source: 'ofac', label: 'OFAC SDN: TEST ENTITY (Digital Currency Address - ETH)' },
    ]);
  });

  test('exploit entries load as source "exploits" next to OFAC rows for the same address', async () => {
    await updateOfac(db.db, serve(sdn([LISTED])));
    await loadExploits(db.db, [{ address: LISTED, label: 'Example exploit', source_url: 'https://example.org/pm' }]);
    const hits = await listScreener(db.db).check([LISTED]);
    expect(hits.map((h) => h.source).sort()).toEqual(['exploits', 'ofac']);
    expect(hits.find((h) => h.source === 'exploits')?.label).toBe('Example exploit (https://example.org/pm)');
    await loadExploits(db.db, []); // the file is authoritative: an emptied file empties the list
    expect((await listScreener(db.db).check([LISTED])).map((h) => h.source)).toEqual(['ofac']);
  });
});

describe('holds', () => {
  test('set, already held, clear, clear again, re-open', async () => {
    const a = await account();
    const e1 = await logEvent(db.db, { accountId: a.id, kind: 'hold_set', action: 'hold', detail: { note: 't' } });
    expect(await setHold(db.db, { accountId: a.id, reason: 'first', eventId: e1 })).toBe(true);
    expect(await setHold(db.db, { accountId: a.id, reason: 'again', eventId: e1 })).toBe(false);
    expect(await isHeld(db.db, a.id)).toBe(true);
    expect((await openHolds(db.db)).map((h) => [h.address, h.reason])).toEqual([[ALICE, 'first']]);
    expect(await clearHold(db.db, { accountId: a.id, note: 'checked' })).toBe(true);
    expect(await clearHold(db.db, { accountId: a.id, note: 'twice' })).toBe(false);
    expect(await isHeld(db.db, a.id)).toBe(false);
    expect(await openHolds(db.db)).toEqual([]);
    expect(await setHold(db.db, { accountId: a.id, reason: 'reopened', eventId: e1 })).toBe(true);
    expect((await db.db.select().from(riskHolds))[0]).toMatchObject({
      reason: 'reopened',
      clearedAt: null,
      clearedNote: null,
    });
  });
});

describe('velocity and capLeft', () => {
  test('today = open + filled orders of the UTC day; null after 7 days; min with the escrow day left', async () => {
    const now = new Date('2026-12-10T15:00:00Z');
    const a = await account(ALICE, new Date('2026-12-08T09:00:00Z'));
    await order(a.id, '100.000000', 'filled', new Date('2026-12-10T01:00:00Z'));
    await order(a.id, '50.000000', 'open', new Date('2026-12-10T14:00:00Z'));
    await order(a.id, '80.000000', 'refunded', new Date('2026-12-10T10:00:00Z')); // refunds do not count
    await order(a.id, '200.000000', 'filled', new Date('2026-12-09T23:59:59Z')); // yesterday
    expect(await velocityLeft(db.db, a, now)).toBe(NEW_ACCOUNT_DAY_CAP - 150_000_000n);
    expect(await velocityLeft(db.db, a, new Date('2026-12-15T09:00:00Z'))).toBeNull();
    const escrow = (perDay: bigint, used: bigint) => ({
      perAccountDay: async () => perDay,
      accountDayTotal: async () => used,
    });
    expect(await capLeft({ db: db.db, escrow: escrow(1_000_000_000n, 0n) }, a, now)).toBe(100_000_000n);
    expect(await capLeft({ db: db.db, escrow: escrow(1_000_000_000n, 950_000_000n) }, a, now)).toBe(50_000_000n);
    expect(await capLeft({ db: db.db, escrow: escrow(1_000_000_000n, 1_200_000_000n) }, a, now)).toBe(0n);
    const later = new Date('2026-12-20T12:00:00Z'); // past the first week: the escrow cap alone
    expect(await capLeft({ db: db.db, escrow: escrow(1_000_000_000n, 300_000_000n) }, a, later)).toBe(700_000_000n);
  });
});
```

- [ ] **Step 3: Run them and see them fail**

Run: `bun test packages/risk services/risk/src/risk-db.test.ts`
Expected: FAIL. Cannot find module `./index` / `./testing/mmdb` (and the `@zelto/risk` exports).

- [ ] **Step 4: Implement**

`packages/risk/src/lists.ts`:

```ts
/**
 * Screening list formats: Treasury's SDN.XML (OFAC) and Zelto's own exploits.json. Parsing is tolerant: any element
 * prefix, any order; an address counts when its ID type mentions "Digital Currency Address" and it is 0x + 40 hex
 * (ETH, USDT, USDC, ARB, ... all share the EVM format).
 */
export type Fetch = (url: string, init?: RequestInit) => Promise<Response>;
export type ListEntry = { address: string; label: string };
export type ExploitEntry = { address: string; label: string; source_url: string };

export const OFAC_SDN_URL = 'https://sanctionslistservice.ofac.treas.gov/api/PublicationPreview/exports/SDN.XML';

const EVM = /^0x[0-9a-fA-F]{40}$/;
export function normalizeAddress(a: string): string | null {
  const v = a.trim();
  return EVM.test(v) ? v.toLowerCase() : null;
}

const decodeXml = (s: string) =>
  s
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, '&');
const tag = (s: string, name: string) =>
  s.match(new RegExp(`<(?:\\w+:)?${name}>([^<]*)</(?:\\w+:)?${name}>`))?.[1]?.trim();

export function parseSdnXml(xml: string): ListEntry[] {
  const out = new Map<string, string>();
  for (const entry of xml.matchAll(/<(?:\w+:)?sdnEntry>([\s\S]*?)<\/(?:\w+:)?sdnEntry>/g)) {
    const body = entry[1] ?? '';
    const name = decodeXml(tag(body, 'lastName') ?? `uid ${tag(body, 'uid') ?? '?'}`);
    for (const id of body.matchAll(/<(?:\w+:)?id>([\s\S]*?)<\/(?:\w+:)?id>/g)) {
      const type = decodeXml(tag(id[1] ?? '', 'idType') ?? '');
      if (!type.includes('Digital Currency Address')) continue;
      const address = normalizeAddress(decodeXml(tag(id[1] ?? '', 'idNumber') ?? ''));
      if (address && !out.has(address)) out.set(address, `OFAC SDN: ${name} (${type})`);
    }
  }
  return [...out].map(([address, label]) => ({ address, label }));
}

export function parseExploits(json: unknown): ExploitEntry[] {
  if (!Array.isArray(json)) throw new Error('exploits.json must be an array');
  return json.map((e, i) => {
    const x = (e ?? {}) as Record<string, unknown>;
    const address = typeof x.address === 'string' ? normalizeAddress(x.address) : null;
    const label = typeof x.label === 'string' ? x.label.trim() : '';
    const source = typeof x.source_url === 'string' ? x.source_url.trim() : '';
    if (!address || !label || !source.startsWith('https://'))
      throw new Error(`exploits.json entry ${i}: needs a 0x address, a label and an https source_url`);
    return { address, label, source_url: source };
  });
}
```

`packages/risk/src/holds.ts`:

```ts
/** Risk events (the audit trail of every decision) and reload holds (set automatically, cleared by an operator). */
import { accounts, type DbOrTx, type RISK_ACTIONS, type RISK_KINDS, riskEvents, riskHolds } from '@zelto/db';
import { and, asc, eq, isNull, sql } from 'drizzle-orm';

export type RiskKind = (typeof RISK_KINDS)[number];
export type RiskAction = (typeof RISK_ACTIONS)[number];

export async function logEvent(
  db: DbOrTx,
  e: { accountId?: string | null; kind: RiskKind; action: RiskAction; detail?: Record<string, unknown> },
): Promise<bigint> {
  const [row] = await db
    .insert(riskEvents)
    .values({ accountId: e.accountId ?? null, kind: e.kind, action: e.action, detail: e.detail ?? {} })
    .returning({ id: riskEvents.id });
  if (!row) throw new Error('risk event insert returned nothing');
  return row.id;
}

/** Puts a reload hold on the account (re-opens a cleared one). False if it was already on hold (unchanged). */
export async function setHold(
  db: DbOrTx,
  h: { accountId: string; reason: string; eventId: bigint },
): Promise<boolean> {
  const rows = await db
    .insert(riskHolds)
    .values({ accountId: h.accountId, reason: h.reason, eventId: h.eventId })
    .onConflictDoUpdate({
      target: riskHolds.accountId,
      set: { reason: h.reason, eventId: h.eventId, createdAt: new Date(), clearedAt: null, clearedNote: null },
      setWhere: sql`${riskHolds.clearedAt} is not null`,
    })
    .returning({ accountId: riskHolds.accountId });
  return rows.length > 0;
}

/** Lifts an open hold. False if the account had none. */
export async function clearHold(
  db: DbOrTx,
  c: { accountId: string; note: string; at?: Date },
): Promise<boolean> {
  const rows = await db
    .update(riskHolds)
    .set({ clearedAt: c.at ?? new Date(), clearedNote: c.note })
    .where(and(eq(riskHolds.accountId, c.accountId), isNull(riskHolds.clearedAt)))
    .returning({ accountId: riskHolds.accountId });
  return rows.length > 0;
}

export async function isHeld(db: DbOrTx, accountId: string): Promise<boolean> {
  const [h] = await db
    .select({ id: riskHolds.accountId })
    .from(riskHolds)
    .where(and(eq(riskHolds.accountId, accountId), isNull(riskHolds.clearedAt)));
  return !!h;
}

export async function openHolds(db: DbOrTx) {
  return db
    .select({
      address: accounts.address,
      accountId: riskHolds.accountId,
      reason: riskHolds.reason,
      since: riskHolds.createdAt,
      eventId: riskHolds.eventId,
    })
    .from(riskHolds)
    .innerJoin(accounts, eq(accounts.id, riskHolds.accountId))
    .where(isNull(riskHolds.clearedAt))
    .orderBy(asc(riskHolds.createdAt));
}
```

`packages/risk/src/screen.ts`:

```ts
/**
 * Screening: `Screener` is the seam a paid provider (Chainalysis, TRM, Elliptic) plugs into later; `listScreener`
 * reads the free lists stored in `screen_list`. The lists are replaced whole per source, in one transaction.
 */
import { type Db, type DbOrTx, screenList } from '@zelto/db';
import { and, eq, inArray, notInArray } from 'drizzle-orm';
import { logEvent } from './holds';
import {
  type ExploitEntry,
  type Fetch,
  type ListEntry,
  normalizeAddress,
  OFAC_SDN_URL,
  parseSdnXml,
} from './lists';

export type ScreenHit = { address: string; source: string; label: string };
export interface Screener {
  check(addresses: readonly string[]): Promise<ScreenHit[]>;
}

export function listScreener(db: DbOrTx): Screener {
  return {
    async check(addresses) {
      const list = [...new Set(addresses.map(normalizeAddress).filter((a): a is string => a !== null))];
      if (!list.length) return [];
      return db
        .select({ address: screenList.address, source: screenList.source, label: screenList.label })
        .from(screenList)
        .where(inArray(screenList.address, list));
    },
  };
}

/** Makes `source` hold exactly `entries` (removals honoured). */
export async function replaceList(db: Db, source: string, entries: ListEntry[]) {
  return db.transaction(async (tx) => {
    const keep = entries.map((e) => e.address);
    const removed = await tx
      .delete(screenList)
      .where(
        keep.length
          ? and(eq(screenList.source, source), notInArray(screenList.address, keep))
          : eq(screenList.source, source),
      )
      .returning({ address: screenList.address });
    const added = entries.length
      ? await tx
          .insert(screenList)
          .values(entries.map((e) => ({ address: e.address, source, label: e.label })))
          .onConflictDoNothing()
          .returning({ address: screenList.address })
      : [];
    return { count: entries.length, added: added.length, removed: removed.length };
  });
}

export type ListUpdate =
  | { ok: true; count: number; added: number; removed: number }
  | { ok: false; error: string };

/** Downloads SDN.XML and replaces the 'ofac' rows. A failure, or zero addresses parsed, keeps the old list. */
export async function updateOfac(db: Db, fetchFn: Fetch = fetch, url = OFAC_SDN_URL): Promise<ListUpdate> {
  let entries: ListEntry[];
  try {
    const res = await fetchFn(url, { signal: AbortSignal.timeout(120_000) });
    if (!res.ok) throw new Error(`SDN.XML: HTTP ${res.status}`);
    entries = parseSdnXml(await res.text());
    if (!entries.length) throw new Error('SDN.XML: no digital currency addresses parsed');
  } catch (e) {
    const error = e instanceof Error ? e.message : String(e);
    await logEvent(db, { kind: 'list_update', action: 'skipped', detail: { source: 'ofac', error } });
    return { ok: false, error };
  }
  const r = await replaceList(db, 'ofac', entries);
  await logEvent(db, { kind: 'list_update', action: 'allowed', detail: { source: 'ofac', ...r } });
  return { ok: true, ...r };
}

/** Loads services/risk/lists/exploits.json (already parsed) as source 'exploits'. */
export async function loadExploits(db: Db, entries: ExploitEntry[]) {
  const r = await replaceList(
    db,
    'exploits',
    entries.map((e) => ({ address: e.address, label: `${e.label} (${e.source_url})` })),
  );
  await logEvent(db, { kind: 'list_update', action: 'allowed', detail: { source: 'exploits', ...r } });
  return r;
}
```

`packages/risk/src/velocity.ts`:

```ts
/**
 * Reload caps (backend spec §8): a new account may reload $250 per UTC day for its first 7 days; the escrow's own
 * per-account day cap always applies. capLeft = min(escrow day left, new-account left), never below zero.
 */
import { type DbOrTx, reloadOrders } from '@zelto/db';
import { and, eq, gte, inArray, lt, sql } from 'drizzle-orm';
import {
  type Address,
  type Chain,
  getAddress,
  type PublicClient,
  parseAbi,
  parseUnits,
  type Transport,
} from 'viem';

export const NEW_ACCOUNT_DAY_CAP = 250_000_000n; // $250, USDC base units
export const NEW_ACCOUNT_DAYS = 7;
const DAY_MS = 86_400_000;

export const utcDayStart = (at: Date) => new Date(Math.floor(at.getTime() / DAY_MS) * DAY_MS);
/** The escrow's day number (block.timestamp / 1 days). */
export const escrowDay = (at: Date) => BigInt(Math.floor(at.getTime() / DAY_MS));

/** New-account cap left today (negative once over); null once the account is past its first 7 days. */
export function newAccountLeft(createdAt: Date, at: Date, usedToday: bigint): bigint | null {
  if (at.getTime() >= createdAt.getTime() + NEW_ACCOUNT_DAYS * DAY_MS) return null;
  return NEW_ACCOUNT_DAY_CAP - usedToday;
}

/** velocity(account, now) of the design: today's open + filled reloads against the new-account cap. */
export async function velocityLeft(
  db: DbOrTx,
  account: { id: string; createdAt: Date },
  at: Date,
): Promise<bigint | null> {
  if (newAccountLeft(account.createdAt, at, 0n) === null) return null;
  const start = utcDayStart(at);
  const [row] = await db
    .select({ total: sql<string>`coalesce(sum(${reloadOrders.amount}), 0)::text` })
    .from(reloadOrders)
    .where(
      and(
        eq(reloadOrders.accountId, account.id),
        inArray(reloadOrders.status, ['open', 'filled']),
        gte(reloadOrders.createdAt, start),
        lt(reloadOrders.createdAt, new Date(start.getTime() + DAY_MS)),
      ),
    );
  return newAccountLeft(account.createdAt, at, parseUnits(row?.total ?? '0', 6));
}

export type EscrowReads = {
  perAccountDay(): Promise<bigint>;
  accountDayTotal(account: Address, day: bigint): Promise<bigint>;
};

const escrowAbi = parseAbi([
  'struct Config { uint128 minReload; uint128 perReload; uint128 perAccountDay; uint128 globalDay; uint64 timeout; uint16 feeBps; uint16 costBps; uint128 costFlat; }',
  'function config() view returns (Config)',
  'function accountDayTotal(address account, uint256 day) view returns (uint256)',
]);

export function viemEscrowReads(client: PublicClient<Transport, Chain>, escrow: Address): EscrowReads {
  return {
    perAccountDay: async () =>
      (await client.readContract({ address: escrow, abi: escrowAbi, functionName: 'config' })).perAccountDay,
    accountDayTotal: (account, day) =>
      client.readContract({ address: escrow, abi: escrowAbi, functionName: 'accountDayTotal', args: [account, day] }),
  };
}

export function capLeftOf(escrowLeft: bigint, velocity: bigint | null): bigint {
  const e = escrowLeft < 0n ? 0n : escrowLeft;
  if (velocity === null) return e;
  const v = velocity < 0n ? 0n : velocity;
  return v < e ? v : e;
}

export type CapAccount = { id: string; address: string; createdAt: Date };

/** USDC base units the account may still reload on the UTC day of `at`. */
export async function capLeft(
  deps: { db: DbOrTx; escrow: EscrowReads },
  account: CapAccount,
  at: Date,
): Promise<bigint> {
  const [perDay, used, velocity] = await Promise.all([
    deps.escrow.perAccountDay(),
    deps.escrow.accountDayTotal(getAddress(account.address), escrowDay(at)),
    velocityLeft(deps.db, account, at),
  ]);
  return capLeftOf(perDay - used, velocity);
}

/** 250_000_000n -> '250.00' (whole cents, rounded down). */
export function formatUsd(units: bigint): string {
  const cents = units / 10_000n;
  return `${cents / 100n}.${(cents % 100n).toString().padStart(2, '0')}`;
}
```

`packages/risk/src/geo.ts`:

```ts
/**
 * Country of an IP from DB-IP's free "IP to Country Lite" MMDB (CC BY 4.0, monthly; credited in the dashboard
 * footer), read with the `maxmind` reader. An IP the database cannot place is allowed (null).
 */
import { type CountryResponse, Reader } from 'maxmind';

export const DEFAULT_BLOCKED = 'CU,IR,KP,SY,RU,BY';

export type Geo = { country: (ip: string | null) => string | null; builtAt: Date };

export function geoFromBuffer(buf: Buffer): Geo {
  const reader = new Reader<CountryResponse>(buf);
  return {
    builtAt: reader.metadata.buildEpoch,
    country: (ip) => {
      if (!ip) return null;
      try {
        return reader.get(ip)?.country?.iso_code ?? null;
      } catch {
        return null; // not an IP, or IPv6 against an IPv4-only database
      }
    },
  };
}

export async function openGeo(path: string): Promise<Geo> {
  return geoFromBuffer(Buffer.from(await Bun.file(path).arrayBuffer()));
}

/** RISK_BLOCKED_COUNTRIES: comma-separated ISO codes (default Cuba, Iran, North Korea, Syria, Russia, Belarus). */
export function parseBlocked(v: string = DEFAULT_BLOCKED): ReadonlySet<string> {
  return new Set(
    v
      .split(',')
      .map((c) => c.trim().toUpperCase())
      .filter((c) => /^[A-Z]{2}$/.test(c)),
  );
}

export const isBlocked = (blocked: ReadonlySet<string>, country: string | null): boolean =>
  country !== null && blocked.has(country);
```

`packages/risk/src/index.ts`:

```ts
export * from './geo';
export * from './holds';
export * from './lists';
export * from './screen';
export * from './velocity';
```

`packages/risk/src/testing/mmdb.ts`:

```ts
/**
 * Writes a tiny MaxMind DB (IPv4, 24-bit records) mapping CIDR ranges to `{ country: { iso_code } }`, the shape of
 * DB-IP's Country Lite, so tests and the local end-to-end run never download the real database.
 * Format (https://maxmind.github.io/MaxMind-DB/): search tree, 16 zero bytes, data section, "\xAB\xCD\xEFMaxMind.com",
 * metadata map. A record equal to node_count means "not found"; a data pointer is node_count + 16 + offset.
 */
export type CountryRange = { cidr: string; country: string };

const utf8 = new TextEncoder();
const control = (type: number, size: number): number[] => {
  if (size >= 29) throw new Error('fixture MMDB writer: field too large');
  return type <= 7 ? [(type << 5) | size] : [size, type - 7]; // extended types: type bits 0, next byte type - 7
};
const str = (s: string): number[] => {
  const b = [...utf8.encode(s)];
  return [...control(2, b.length), ...b];
};
const u32 = (n: number): number[] => [...control(6, 4), (n >>> 24) & 255, (n >>> 16) & 255, (n >>> 8) & 255, n & 255];
const map = (entries: [string, number[]][]): number[] => [
  ...control(7, entries.length),
  ...entries.flatMap(([k, v]) => [...str(k), ...v]),
];
const array = (items: number[][]): number[] => [...control(11, items.length), ...items.flat()];

type Rec = { node: number } | { data: number } | null;

/** buildEpoch default: 2026-12-01T00:00:00Z. */
export function countryMmdb(ranges: CountryRange[], buildEpoch = 1_796_083_200): Buffer {
  const data: number[] = [];
  const offsets = new Map<string, number>();
  const dataFor = (country: string) => {
    let at = offsets.get(country);
    if (at === undefined) {
      at = data.length;
      offsets.set(country, at);
      data.push(...map([['country', map([['iso_code', str(country)]])]]));
    }
    return at;
  };
  const nodes: [Rec, Rec][] = [[null, null]];
  for (const { cidr, country } of ranges) {
    const [ip = '', bits = ''] = cidr.split('/');
    const prefix = Number(bits);
    const value = ip.split('.').reduce((n, o) => n * 256 + Number(o), 0);
    let node = 0;
    for (let i = 0; i < prefix; i++) {
      const side: 0 | 1 = Math.floor(value / 2 ** (31 - i)) % 2 === 0 ? 0 : 1;
      const here = nodes[node] as [Rec, Rec];
      if (i === prefix - 1) {
        here[side] = { data: dataFor(country) };
        break;
      }
      const next = here[side];
      if (next && 'node' in next) {
        node = next.node;
      } else {
        nodes.push([null, null]);
        node = nodes.length - 1;
        here[side] = { node };
      }
    }
  }
  const count = nodes.length;
  const record = (r: Rec) => (r === null ? count : 'node' in r ? r.node : count + 16 + r.data);
  const tree = nodes.flatMap((pair) =>
    pair.flatMap((r) => {
      const v = record(r);
      return [(v >>> 16) & 255, (v >>> 8) & 255, v & 255];
    }),
  );
  const meta = map([
    ['node_count', u32(count)],
    ['record_size', u32(24)],
    ['ip_version', u32(4)],
    ['database_type', str('DBIP-Country-Lite')],
    ['languages', array([str('en')])],
    ['binary_format_major_version', u32(2)],
    ['binary_format_minor_version', u32(0)],
    ['build_epoch', u32(buildEpoch)],
    ['description', map([['en', str('Zelto test fixture')]])],
  ]);
  return Buffer.from([
    ...tree,
    ...new Array<number>(16).fill(0),
    ...data,
    0xab,
    0xcd,
    0xef,
    ...utf8.encode('MaxMind.com'),
    ...meta,
  ]);
}
```

- [ ] **Step 5: Run the tests again**

Run: `bunx biome format --write packages/risk services/risk && bun test packages/risk services/risk`
Expected: PASS. Fixture check: if `maxmind` rejects the fixture, compare the metadata keys with the spec link in the
file header. Do not weaken the tests.

- [ ] **Step 6: Check**

Run: `bun run lint && bun run typecheck && bun test packages`
Expected: all green.

### Task 3: Indexer: USDC `Transfer` → `deposits`

**Files:**
- Modify: `packages/chain/src/events.ts` (after line 58)
- Modify: `services/indexer/src/decode.ts` (lines 1-60)
- Modify: `services/indexer/src/indexer.ts` (line 14 import; line 105)
- Modify: `services/indexer/src/project.ts` (imports lines 5-17; `applyLog` switch before `default:` at line 150)
- Test: `services/indexer/src/indexer.test.ts`

**Interfaces:**
- Consumes: `deposits`, `accounts` (Task 1).
- Produces:
  - In `@zelto/chain`: `USDC_EVENTS`, `INDEXED_EVENTS`, `type IndexedContract = keyof typeof INDEXED_EVENTS`.
  - In the indexer: `LogRow.contract: IndexedContract`, and `wanted(contracts: Map<string, IndexedContract>, log: RawLog): boolean`.
  - `chain_logs` rows with `contract = 'usdc'`, `event = 'Transfer'` and `args = { from, to, value }`, addresses checksummed.

- [ ] **Step 1: Write the failing tests**

In `services/indexer/src/indexer.test.ts`:
- Add `deposits` to the `@zelto/db` import, and `parseAbi` to the `viem` import.
- After the `opened` helper, add:

```ts
const USDC_TEST_EVENTS = parseAbi([
  'event Transfer(address indexed from, address indexed to, uint256 value)',
  'event Approval(address indexed owner, address indexed spender, uint256 value)',
]);
/** A raw log from the deployment's USDC (not a Zelto contract, so not in ZELTO_EVENTS). */
function usdcLog(eventName: 'Transfer' | 'Approval', args: Record<string, unknown>): ReturnType<typeof makeLog> {
  const ev = USDC_TEST_EVENTS.find((x) => x.name === eventName) as AbiEvent;
  const topics = encodeEventTopics({ abi: [ev], eventName, args: args as never }) as [Hex, ...Hex[]];
  const nonIndexed = ev.inputs.filter((i) => !i.indexed);
  const data = encodeAbiParameters(nonIndexed, nonIndexed.map((i) => args[i.name as string]) as never);
  return { address: DEPLOYMENT.usdc, topics, data };
}
```

Then, inside `describe('indexer', …)`, add:

```ts
  test('USDC transfers to Zelto accounts become deposits; other transfers and Approvals do not', async () => {
    await db.db.insert(accounts).values({ address: ALICE });
    chain.mine(
      usdcLog('Transfer', { from: BOB, to: ALICE, value: parseUnits('5', 6) }),
      usdcLog('Transfer', { from: ALICE, to: addr(0x99), value: parseUnits('1', 6) }),
      usdcLog('Approval', { owner: ALICE, spender: DEPLOYMENT.reloadEscrow, value: parseUnits('100', 6) }),
    );
    const r = await indexer.poll();
    expect(r?.inserted).toBe(2); // the two transfers; the Approval is not stored
    expect(await db.db.select().from(deposits)).toEqual([
      expect.objectContaining({ fromAddr: BOB.toLowerCase(), amount: '5.000000', logIndex: 0, screenedAt: null }),
    ]);
    chain.mine();
    const again = await indexer.poll(); // the re-read window includes the Approval again: no false reorg
    expect(again?.reorgFrom).toBeUndefined();
    expect(await db.db.select().from(chainLogs)).toHaveLength(2);
  });

  test('a reorg rebuilds deposits from the kept logs', async () => {
    await db.db.insert(accounts).values({ address: ALICE });
    chain.mine(usdcLog('Transfer', { from: BOB, to: ALICE, value: parseUnits('5', 6) }));
    const n = chain.mine(usdcLog('Transfer', { from: BOB, to: ALICE, value: parseUnits('7', 6) }));
    await indexer.poll();
    expect(await db.db.select().from(deposits)).toHaveLength(2);
    chain.reorgFrom(n);
    chain.mine();
    const r = await indexer.poll();
    expect(r?.reorgFrom).toBe(n);
    expect((await db.db.select().from(deposits)).map((d) => d.amount)).toEqual(['5.000000']);
  });
```

- [ ] **Step 2: Run them and see them fail**

Run: `bun test services/indexer`
Expected: the two new tests FAIL. `inserted` is 0 because USDC logs are not decoded, and `deposits` is empty. The 15
existing tests pass.

- [ ] **Step 3: Implement**

In `packages/chain/src/events.ts`, after `export type ZeltoContract = keyof typeof ZELTO_EVENTS;` (line 58), add:

```ts
/**
 * USDC's Transfer, for the deposits projection (M9a screening). USDC is not a Zelto contract: it stays out of
 * ZELTO_EVENTS, which scripts/check-abis.ts compares with Zelto's own artifacts.
 */
export const USDC_EVENTS = parseAbi(['event Transfer(address indexed from, address indexed to, uint256 value)']);
/** Everything the indexer decodes: Zelto's contracts plus USDC Transfer. */
export const INDEXED_EVENTS = { ...ZELTO_EVENTS, usdc: USDC_EVENTS } as const;
export type IndexedContract = keyof typeof INDEXED_EVENTS;
```

In `services/indexer/src/decode.ts`:
- Replace the import lines and `LogRow`'s `contract` field.
- Replace `contractsOf` and `decodeLog`'s `contracts` parameter type and ABI lookup.
- Add `wanted`.

The file's first 60 lines become:

```ts
import {
  INDEXED_EVENTS,
  type IndexedContract,
  ZELTO_EVENTS,
  type ZeltoContract,
  type ZeltoDeployment,
} from '@zelto/chain';
import { type Abi, type Address, decodeEventLog, getAddress, toEventSelector } from 'viem';
import type { RawLog } from './source';

/** A decoded log in storage form: args are JSON-safe (bigints as decimal strings, addresses checksummed). */
export type LogRow = {
  chainId: number;
  blockNumber: bigint;
  blockHash: string;
  blockTime: Date;
  txHash: string;
  logIndex: number;
  address: string;
  contract: IndexedContract;
  event: string;
  args: Record<string, unknown>;
};

const toJson = (v: unknown): unknown => {
  if (typeof v === 'bigint') return v.toString();
  if (Array.isArray(v)) return v.map(toJson);
  if (v && typeof v === 'object')
    return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, toJson(x)]));
  return v;
};

const TRANSFER_TOPIC = toEventSelector('Transfer(address,address,uint256)');

/** Maps contract addresses of a deployment to the name used for decoding (Zelto contracts + the USDC token). */
export function contractsOf(d: ZeltoDeployment): Map<string, IndexedContract> {
  const m = new Map<string, IndexedContract>();
  for (const name of Object.keys(ZELTO_EVENTS) as ZeltoContract[]) m.set(getAddress(d[name]), name);
  m.set(getAddress(d.usdc), 'usdc');
  return m;
}

/**
 * Logs worth storing: everything from Zelto's contracts, only Transfer from USDC. Filtering before the reorg
 * comparison matters: an unstored Approval in the re-read window would otherwise look like a reorg on every poll.
 */
export function wanted(contracts: Map<string, IndexedContract>, log: RawLog): boolean {
  const c = contracts.get(getAddress(log.address));
  if (!c) return false;
  return c !== 'usdc' || log.topics[0]?.toLowerCase() === TRANSFER_TOPIC;
}

export function decodeLog(
  chainId: number,
  contracts: Map<string, IndexedContract>,
  log: RawLog,
  blockTime: Date,
): LogRow | null {
  const contract = contracts.get(getAddress(log.address));
  if (!contract) return null;
  let decoded: { eventName: string; args: unknown };
  try {
    decoded = decodeEventLog({ abi: INDEXED_EVENTS[contract] as Abi, topics: log.topics, data: log.data });
  } catch {
    return null; // not one of ours (cannot happen for our own contracts; scripts/check-abis.ts guards drift)
  }
  return {
    chainId,
    blockNumber: log.blockNumber,
    blockHash: log.blockHash,
    blockTime,
    txHash: log.transactionHash,
    logIndex: log.logIndex,
    address: getAddress(log.address as Address),
    contract,
    event: decoded.eventName,
    args: toJson(decoded.args) as Record<string, unknown>,
  };
}
```

In `services/indexer/src/indexer.ts`:
- Change the import on line 14 to `import { contractsOf, decodeLog, type LogRow, wanted } from './decode';`.
- Change line 105 to:

```ts
    const fetched = logs.filter((l) => wanted(this.contracts, l)).sort((x, y) =>
```

(the sort comparator lines that follow stay as they are).

In `services/indexer/src/project.ts`, add `deposits` to the `@zelto/db` import, and in `applyLog` add before `default:`:

```ts
    case 'usdc.Transfer': {
      // Only transfers to existing Zelto accounts; never create an account here. Transfers that arrived before the
      // account existed are projected by the risk service's syncDeposits (services/risk/src/jobs.ts).
      const [acct] = await tx
        .select({ id: accounts.id })
        .from(accounts)
        .where(eq(accounts.address, getAddress(a.to as string)));
      if (!acct) return;
      await tx
        .insert(deposits)
        .values({
          tx: row.txHash,
          logIndex: row.logIndex,
          accountId: acct.id,
          fromAddr: (a.from as string).toLowerCase(),
          amount: usdc(a.value as string),
          block: row.blockNumber,
          at: row.blockTime,
        })
        .onConflictDoNothing();
      return;
    }
```

- [ ] **Step 4: Run the tests again**

Run: `bun test services/indexer`
Expected: PASS (17 tests).

- [ ] **Step 5: Check**

Run: `bun run check:abis` (after `cd contracts && forge build && cd ..`), then `bun run lint && bun run typecheck`
Expected: `check:abis` prints `ok` for the 6 Zelto contracts (USDC is not checked). Lint and typecheck are clean.

### Task 4: Screening jobs and the worker loop

**Files:**
- Create: `services/risk/src/jobs.ts`, `services/risk/src/index.ts`, `services/risk/lists/exploits.json`, `services/risk/src/jobs.test.ts`
- Modify: `services/worker/package.json` (dependencies), `services/worker/src/main.ts` (header lines 1-16, imports lines 17-41, after line 75 `const { db } = connect();`)

**Interfaces:**
- Consumes: from Task 2, `Screener`, `listScreener`, `updateOfac`, `loadExploits`, `parseExploits`, `logEvent`, `setHold`, `Fetch`; and `deposits` filled by Task 3.
- Produces (exported from `@zelto/risk-ops`):
  - `EXPLOITS_PATH: string`
  - `syncDeposits(db: Db, opts?: { recentOnly?: boolean }): Promise<number>`
  - `screenDeposits(db: Db, screener: Screener, rows: (typeof deposits.$inferSelect)[], log?: (m: string) => void): Promise<{ hits: number; held: number }>`
  - `screenNewDeposits(o: { db: Db; screener: Screener; log?: (m: string) => void; batch?: number }): Promise<{ screened: number; hits: number; held: number }>`
  - `rescreenAll(o: { db: Db; screener: Screener; log?: (m: string) => void }): Promise<{ screened: number; hits: number; held: number }>`
  - `dailyListUpdate(o: { db: Db; screener: Screener; fetch?: Fetch; exploitsPath?: string; log?: (m: string) => void }): Promise<{ ofac: ListUpdate; exploits: { ok: true; count: number } | { ok: false; error: string }; rescreen: { screened: number; hits: number; held: number } }>`
  - `startScreening(o: { db: Db; screener: Screener; fetch?: Fetch; exploitsPath?: string; log?: (m: string) => void; onError?: (e: unknown) => void; everyMs?: number; dailyMs?: number }): () => void`

- [ ] **Step 1: Write the failing tests**

`services/risk/lists/exploits.json`:

```json
[]
```

`services/risk/src/jobs.test.ts`:

```ts
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { accounts, chainLogs, riskEvents } from '@zelto/db';
import { testDb } from '@zelto/db/testing';
import { clearHold, isHeld, listScreener, parseExploits, updateOfac } from '@zelto/risk';
import { eq } from 'drizzle-orm';
import { getAddress, keccak256, toHex } from 'viem';
import { dailyListUpdate, EXPLOITS_PATH, rescreenAll, screenNewDeposits, syncDeposits } from './jobs';
import { ALICE, CLEAN, LISTED, sdn, serve } from './risk-db.test';

let db: Awaited<ReturnType<typeof testDb>>;
beforeAll(async () => {
  db = await testDb();
});
afterAll(async () => {
  await db.close();
});
beforeEach(async () => {
  await db.reset();
});

const account = async () => {
  const [a] = await db.db.insert(accounts).values({ address: ALICE }).returning();
  return a as typeof accounts.$inferSelect;
};
/** A USDC Transfer as the indexer stores it in chain_logs. */
const transferLog = (n: number, from: string, to: string, value: bigint) =>
  db.db.insert(chainLogs).values({
    chainId: 31337,
    blockNumber: BigInt(100 + n),
    blockHash: keccak256(toHex(`block-${n}`)),
    blockTime: new Date(),
    txHash: keccak256(toHex(`tx-${n}`)),
    logIndex: 0,
    address: getAddress(`0x${'a1'.repeat(19)}a2`),
    contract: 'usdc',
    event: 'Transfer',
    args: { from: getAddress(from), to: getAddress(to), value: value.toString() },
  });

describe('deposit screening', () => {
  test('a deposit from a listed sender holds the account once; a cleared hold stays cleared for it', async () => {
    const a = await account();
    await updateOfac(db.db, serve(sdn([LISTED])));
    await transferLog(1, LISTED, ALICE, 5_000_000n);
    await transferLog(2, CLEAN, ALICE, 7_000_000n);
    await transferLog(3, LISTED, `0x${'99'.repeat(20)}`, 1n); // not a Zelto account
    const screener = listScreener(db.db);
    expect(await screenNewDeposits({ db: db.db, screener })).toEqual({ screened: 2, hits: 1, held: 1 });
    expect(await screenNewDeposits({ db: db.db, screener })).toEqual({ screened: 0, hits: 0, held: 0 });
    const hits = await db.db.select().from(riskEvents).where(eq(riskEvents.kind, 'deposit_hit'));
    expect(hits).toEqual([expect.objectContaining({ accountId: a.id, action: 'hold' })]);
    expect(await isHeld(db.db, a.id)).toBe(true);

    await clearHold(db.db, { accountId: a.id, note: 'reviewed' });
    expect((await rescreenAll({ db: db.db, screener })).held).toBe(0); // same deposit: not held again
    expect(await isHeld(db.db, a.id)).toBe(false);

    await transferLog(4, LISTED, ALICE, 1_000_000n); // a new deposit from the same sender
    expect((await screenNewDeposits({ db: db.db, screener })).held).toBe(1);
  });

  test('a transfer received before the account existed is screened once the account appears', async () => {
    await updateOfac(db.db, serve(sdn([LISTED])));
    await transferLog(1, LISTED, ALICE, 5_000_000n);
    expect(await syncDeposits(db.db)).toBe(0);
    const a = await account();
    expect(await syncDeposits(db.db)).toBe(1);
    expect(await syncDeposits(db.db)).toBe(0);
    expect((await screenNewDeposits({ db: db.db, screener: listScreener(db.db) })).held).toBe(1);
    expect(await isHeld(db.db, a.id)).toBe(true);
  });

  test('the daily job refreshes both lists and rescreens old deposits', async () => {
    const a = await account();
    await transferLog(1, LISTED, ALICE, 5_000_000n);
    const screener = listScreener(db.db);
    expect((await screenNewDeposits({ db: db.db, screener })).hits).toBe(0); // not listed yet
    const r = await dailyListUpdate({ db: db.db, screener, fetch: serve(sdn([LISTED])) });
    expect(r.ofac.ok).toBe(true);
    expect(r.exploits).toEqual({ ok: true, count: 0 });
    expect(r.rescreen).toMatchObject({ hits: 1, held: 1 });
    expect(await isHeld(db.db, a.id)).toBe(true);
  });

  test('the shipped exploits.json parses', async () => {
    expect(Array.isArray(parseExploits(await Bun.file(EXPLOITS_PATH).json()))).toBe(true);
  });
});
```

- [ ] **Step 2: Run them and see them fail**

Run: `bun test services/risk/src/jobs.test.ts`
Expected: FAIL. Cannot find module `./jobs`.

- [ ] **Step 3: Implement**

`services/risk/src/jobs.ts`:

```ts
/**
 * Screening jobs (M9a, backend spec §8). Every 30 s: project USDC transfers to new accounts, then screen unscreened
 * deposits; a listed sender puts the receiving account on hold (risk_events deposit_hit/hold + risk_holds), once per
 * deposit. Daily: refresh OFAC (a failure keeps the old list) and exploits.json, then rescreen every deposit sender
 * (a new listing catches old money). Zelto-to-Zelto payments are USDC transfers too and are screened the same way.
 */
import { join } from 'node:path';
import { type Db, deposits, riskEvents } from '@zelto/db';
import {
  type Fetch,
  type ListUpdate,
  loadExploits,
  logEvent,
  parseExploits,
  type Screener,
  type ScreenHit,
  setHold,
  updateOfac,
} from '@zelto/risk';
import { and, asc, eq, isNull, sql } from 'drizzle-orm';

export const EXPLOITS_PATH = join(import.meta.dir, '..', 'lists', 'exploits.json');
type Log = (msg: string) => void;
type Deposit = typeof deposits.$inferSelect;

/**
 * Projects stored USDC transfers to Zelto accounts into deposits (the indexer only projects transfers to accounts
 * that already exist). `recentOnly`: accounts created in the last day (the 30 s pass); the daily pass does all.
 */
export async function syncDeposits(db: Db, opts: { recentOnly?: boolean } = {}): Promise<number> {
  const recent = opts.recentOnly ? sql`and a.created_at > now() - interval '1 day'` : sql``;
  const rows = await db.execute(sql`
    insert into deposits (tx, log_index, account_id, from_addr, amount, block, at)
    select l.tx_hash, l.log_index, a.id, lower(l.args->>'from'), (l.args->>'value')::numeric / 1000000,
           l.block_number, l.block_time
    from chain_logs l
    join accounts a on lower(a.address) = lower(l.args->>'to')
    where l.contract = 'usdc' and l.event = 'Transfer' ${recent}
    on conflict do nothing
    returning tx`);
  return rows.length;
}

export async function screenDeposits(
  db: Db,
  screener: Screener,
  rows: Deposit[],
  log: Log = () => {},
): Promise<{ hits: number; held: number }> {
  if (!rows.length) return { hits: 0, held: 0 };
  const listed = new Map<string, ScreenHit[]>();
  for (const h of await screener.check(rows.map((r) => r.fromAddr)))
    listed.set(h.address, [...(listed.get(h.address) ?? []), h]);
  let hits = 0;
  let held = 0;
  for (const d of rows) {
    const found = listed.get(d.fromAddr);
    if (!found) continue;
    hits++;
    const newHold = await db.transaction(async (tx) => {
      const [seen] = await tx
        .select({ id: riskEvents.id })
        .from(riskEvents)
        .where(
          and(
            eq(riskEvents.kind, 'deposit_hit'),
            sql`${riskEvents.detail}->>'tx' = ${d.tx}`,
            sql`(${riskEvents.detail}->>'logIndex')::int = ${d.logIndex}`,
          ),
        );
      if (seen) return false; // one hit per deposit: a cleared hold is not re-opened by the same money
      const eventId = await logEvent(tx, {
        accountId: d.accountId,
        kind: 'deposit_hit',
        action: 'hold',
        detail: { tx: d.tx, logIndex: d.logIndex, from: d.fromAddr, amount: d.amount, lists: found },
      });
      return setHold(tx, {
        accountId: d.accountId,
        reason: `USDC received from a listed address (${found.map((f) => f.label).join('; ')})`,
        eventId,
      });
    });
    if (newHold) {
      held++;
      log(`hold: account ${d.accountId} received ${d.amount} USDC from listed ${d.fromAddr}`);
    }
  }
  return { hits, held };
}

export async function screenNewDeposits(o: { db: Db; screener: Screener; log?: Log; batch?: number }) {
  await syncDeposits(o.db, { recentOnly: true });
  const rows = await o.db
    .select()
    .from(deposits)
    .where(isNull(deposits.screenedAt))
    .orderBy(asc(deposits.block), asc(deposits.logIndex))
    .limit(o.batch ?? 1000);
  const r = await screenDeposits(o.db, o.screener, rows, o.log);
  if (rows.length)
    await o.db
      .update(deposits)
      .set({ screenedAt: new Date() })
      .where(
        sql`(${deposits.tx}, ${deposits.logIndex}) in (${sql.join(
          rows.map((d) => sql`(${d.tx}, ${d.logIndex})`),
          sql`, `,
        )})`,
      );
  return { screened: rows.length, ...r };
}

export async function rescreenAll(o: { db: Db; screener: Screener; log?: Log }) {
  await syncDeposits(o.db);
  let screened = 0;
  let hits = 0;
  let held = 0;
  for (;;) {
    const rows = await o.db
      .select()
      .from(deposits)
      .orderBy(asc(deposits.block), asc(deposits.tx), asc(deposits.logIndex))
      .limit(5000)
      .offset(screened);
    if (!rows.length) break;
    const r = await screenDeposits(o.db, o.screener, rows, o.log);
    screened += rows.length;
    hits += r.hits;
    held += r.held;
  }
  return { screened, hits, held };
}

export async function dailyListUpdate(o: {
  db: Db;
  screener: Screener;
  fetch?: Fetch;
  exploitsPath?: string;
  log?: Log;
}): Promise<{
  ofac: ListUpdate;
  exploits: { ok: true; count: number } | { ok: false; error: string };
  rescreen: { screened: number; hits: number; held: number };
}> {
  const log = o.log ?? (() => {});
  const ofac = await updateOfac(o.db, o.fetch);
  log(ofac.ok ? `OFAC: ${ofac.count} addresses (+${ofac.added} -${ofac.removed})` : `OFAC kept: ${ofac.error}`);
  let exploits: { ok: true; count: number } | { ok: false; error: string };
  try {
    const entries = parseExploits(await Bun.file(o.exploitsPath ?? EXPLOITS_PATH).json());
    exploits = { ok: true, count: (await loadExploits(o.db, entries)).count };
  } catch (e) {
    const error = e instanceof Error ? e.message : String(e);
    await logEvent(o.db, { kind: 'list_update', action: 'skipped', detail: { source: 'exploits', error } });
    exploits = { ok: false, error };
  }
  const rescreen = await rescreenAll(o);
  log(`rescreened ${rescreen.screened} deposits: ${rescreen.hits} hits, ${rescreen.held} new holds`);
  return { ofac, exploits, rescreen };
}

/** The worker's loop: list refresh now and daily, deposit screening every `everyMs` (default 30 s). */
export function startScreening(o: {
  db: Db;
  screener: Screener;
  fetch?: Fetch;
  exploitsPath?: string;
  log?: Log;
  onError?: (e: unknown) => void;
  everyMs?: number;
  dailyMs?: number;
}): () => void {
  const log = o.log ?? (() => {});
  const onError = o.onError ?? console.error;
  let busy = false;
  const pass = async () => {
    if (busy) return;
    busy = true;
    try {
      const r = await screenNewDeposits(o);
      if (r.hits) log(`${r.screened} deposits screened: ${r.hits} hits, ${r.held} new holds`);
    } catch (e) {
      onError(e);
    } finally {
      busy = false;
    }
  };
  const daily = () => dailyListUpdate({ ...o, log }).catch(onError);
  void daily();
  void pass();
  const t1 = setInterval(pass, o.everyMs ?? 30_000);
  const t2 = setInterval(daily, o.dailyMs ?? 86_400_000);
  return () => {
    clearInterval(t1);
    clearInterval(t2);
  };
}
```

`services/risk/src/index.ts`:

```ts
export * from './jobs';
```

Worker:
- Add `"@zelto/risk": "workspace:*"` and `"@zelto/risk-ops": "workspace:*"` to `services/worker/package.json`
  `dependencies`, then run `bun install`.
- In `services/worker/src/main.ts`, add to the header comment (after the `KEEPER_INTERVAL_MS` line):

```
 *   RISK_BLOCKED_COUNTRIES (default CU,IR,KP,SY,RU,BY), RISK_SCREEN_INTERVAL_MS (default 30000)
 * Risk (M9a): deposit screening every 30 s, OFAC + exploits.json daily, filler risk hook, keeper risk controls.
```

Add the imports:

```ts
import { listScreener } from '@zelto/risk';
import { startScreening } from '@zelto/risk-ops';
```

After `const { db } = connect();`, add:

```ts
const screener = listScreener(db);
startScreening({
  db,
  screener,
  log: log('risk'),
  onError: (e) => console.error('[risk]', e),
  everyMs: Number(env.RISK_SCREEN_INTERVAL_MS ?? 30_000),
});
```

Change the final `console.log` to say ``filler, keeper, cashback and risk screening running for …``.

- [ ] **Step 4: Run the tests again**

Run: `bunx biome format --write services/risk && bun test services/risk`
Expected: PASS (all files in `services/risk`).

- [ ] **Step 5: Check**

Run: `bun run lint && bun run typecheck`
Expected: clean.

### Task 5: Filler risk hook

**Files:**
- Create: `services/risk/src/hook.ts`
- Modify: `services/risk/src/index.ts`, `services/filler/package.json` (devDependencies), `services/worker/src/main.ts` (the `new Filler(…)` call, lines 83-86)
- Test: `services/filler/src/filler.test.ts` (imports lines 1-11; append a `describe`), `services/risk/src/risk-db.test.ts` (append)

**Interfaces:**
- Consumes:
  - `RiskCheck` (existing, `filler.ts:33`): `(order: Order) => Promise<{ ok: true } | { ok: false; reason: string }>`.
  - From Task 2: `Screener`, `isHeld`, `logEvent`, `setHold`, `velocityLeft`.
- Produces:
  - `type RiskResult = { ok: true } | { ok: false; reason: string }`
  - `fillerRiskCheck(o: { db: Db; screener: Screener; log?: (m: string) => void }): (order: { id: bigint; accountId: string; amount: string; createdAt: Date }) => Promise<RiskResult>`
  - It is structurally assignable to `RiskCheck`, so there is no import cycle with `@zelto/filler`.
  - Skip reasons are exactly `'account on hold'`, `'account address listed'`, `'over the new-account daily cap'`.
    `card_topups.note` stores them as `risk: <reason>`.

- [ ] **Step 1: Write the failing tests**

Append to `services/risk/src/risk-db.test.ts` (and add `import { fillerRiskCheck } from './hook';` and `import { eq } from 'drizzle-orm';` to its imports):

```ts
describe('filler hook', () => {
  test('hold, listed account address, new-account cap', async () => {
    const now = new Date();
    const a = await account();
    const check = fillerRiskCheck({ db: db.db, screener: listScreener(db.db) });
    const o1 = await order(a.id, '200.000000', 'open', now);
    expect(await check(o1)).toEqual({ ok: true });
    const o2 = await order(a.id, '60.000000', 'open', now); // 260 today > 250
    expect(await check(o2)).toEqual({ ok: false, reason: 'over the new-account daily cap' });
    const [v] = await db.db.select().from(riskEvents).where(eq(riskEvents.kind, 'velocity'));
    expect(v).toMatchObject({ accountId: a.id, action: 'skipped' });

    await db.db.insert(screenList).values({ address: ALICE.toLowerCase(), source: 'exploits', label: 'test' });
    expect(await check(o1)).toEqual({ ok: false, reason: 'account address listed' });
    expect(await isHeld(db.db, a.id)).toBe(true);
    const [hit] = await db.db.select().from(riskEvents).where(eq(riskEvents.kind, 'order_hit'));
    expect(hit).toMatchObject({ accountId: a.id, action: 'hold' });
    expect(await check(o1)).toEqual({ ok: false, reason: 'account on hold' });
  });
});
```

In `services/filler/src/filler.test.ts`:
- Add to the imports:

```ts
import { logEvent, listScreener, setHold } from '@zelto/risk';
import { fillerRiskCheck } from '@zelto/risk-ops';
```

- Add `riskHolds, screenList` to the `@zelto/db` import.
- Append:

```ts
describe('risk hook (M9a)', () => {
  const risky = () => filler({ risk: fillerRiskCheck({ db: db.db, screener: listScreener(db.db) }) });

  test('a held account is skipped before any supplier call and refunds at the deadline', async () => {
    const card = await issuedCard(ALICE);
    const id = await openOrder(card.cardRef, ALICE, 50);
    const [acct] = await db.db.select().from(accounts).where(eq(accounts.address, ALICE));
    const accountId = acct?.id as string;
    await setHold(db.db, {
      accountId,
      reason: 'test',
      eventId: await logEvent(db.db, { accountId, kind: 'hold_set', action: 'hold', detail: { note: 'test' } }),
    });
    const f = risky();
    await f.tick();
    expect(await topup(id)).toMatchObject({ status: 'skipped', note: 'risk: account on hold' });
    expect(topupPosts()).toBe(0);
    clock = new Date(clock.getTime() + 16 * 60_000);
    await f.tick();
    expect(escrow.refunds).toEqual([id]);
  });

  test('an order whose account address is listed is skipped and the account is held', async () => {
    const card = await issuedCard(BOB);
    await db.db.insert(screenList).values({ address: BOB.toLowerCase(), source: 'ofac', label: 'test listing' });
    const id = await openOrder(card.cardRef, BOB, 50);
    await risky().tick();
    expect(await topup(id)).toMatchObject({ status: 'skipped', note: 'risk: account address listed' });
    expect(await db.db.select().from(riskHolds)).toHaveLength(1);
    expect(topupPosts()).toBe(0);
  });

  test('over the new-account cap is skipped (escrow backstop); within it the reload is filled', async () => {
    const a = await issuedCard(ALICE);
    const over = await openOrder(a.cardRef, ALICE, 300);
    const f = risky();
    await f.tick();
    expect(await topup(over)).toMatchObject({ status: 'skipped', note: 'risk: over the new-account daily cap' });
    const b = await issuedCard(BOB);
    const ok = await openOrder(b.cardRef, BOB, 200);
    await until(async () => (await topup(ok))?.status === 'filled', f);
  });
});
```

Add `"@zelto/risk": "workspace:*"` and `"@zelto/risk-ops": "workspace:*"` to `services/filler/package.json`
`devDependencies`, and run `bun install`.

- [ ] **Step 2: Run them and see them fail**

Run: `bun test services/risk/src/risk-db.test.ts services/filler/src/filler.test.ts`
Expected: FAIL. `./hook` does not exist, and `fillerRiskCheck` is not exported by `@zelto/risk-ops`.

- [ ] **Step 3: Implement**

`services/risk/src/hook.ts`:

```ts
/**
 * Risk hooks for the filler and the keeper (M9a). Structural types only: no dependency on either service.
 *   filler: hold -> skipped; the order's account address listed -> order_hit + hold -> skipped; over the new-account
 *           cap -> velocity event -> skipped (a backstop: the API already refuses above capLeft). Skipped orders
 *           refund at their deadline.
 */
import { accounts, type Db } from '@zelto/db';
import { isHeld, logEvent, type Screener, setHold, velocityLeft } from '@zelto/risk';
import { eq } from 'drizzle-orm';

export type RiskResult = { ok: true } | { ok: false; reason: string };
type OrderLike = { id: bigint; accountId: string; amount: string; createdAt: Date };

export function fillerRiskCheck(o: { db: Db; screener: Screener; log?: (m: string) => void }) {
  const log = o.log ?? (() => {});
  return async (order: OrderLike): Promise<RiskResult> => {
    const [acct] = await o.db.select().from(accounts).where(eq(accounts.id, order.accountId));
    if (!acct) return { ok: false, reason: 'unknown account' };
    if (await isHeld(o.db, acct.id)) return { ok: false, reason: 'account on hold' };

    const hits = await o.screener.check([acct.address]);
    if (hits.length) {
      await o.db.transaction(async (tx) => {
        const eventId = await logEvent(tx, {
          accountId: acct.id,
          kind: 'order_hit',
          action: 'hold',
          detail: { order: order.id.toString(), address: acct.address.toLowerCase(), lists: hits },
        });
        await setHold(tx, {
          accountId: acct.id,
          reason: `account address listed (${hits.map((h) => h.label).join('; ')})`,
          eventId,
        });
      });
      log(`order ${order.id}: account ${acct.address} is listed: held`);
      return { ok: false, reason: 'account address listed' };
    }

    const left = await velocityLeft(o.db, acct, order.createdAt);
    if (left !== null && left < 0n) {
      await logEvent(o.db, {
        accountId: acct.id,
        kind: 'velocity',
        action: 'skipped',
        detail: { order: order.id.toString(), amount: order.amount, over: (-left).toString() },
      });
      return { ok: false, reason: 'over the new-account daily cap' };
    }
    return { ok: true };
  };
}
```

Change `services/risk/src/index.ts` to:

```ts
export * from './hook';
export * from './jobs';
```

In `services/worker/src/main.ts`:
- Add `fillerRiskCheck` to the `@zelto/risk-ops` import.
- Change the filler construction to:

```ts
const filler = new Filler(
  { db, izipay, payer: sandboxPayer(izipay), escrow: viemEscrow(publicClient, relayer, d.reloadEscrow) },
  {
    marginMs: Number(env.FILLER_MARGIN_MS ?? 120_000),
    log: log('filler'),
    risk: fillerRiskCheck({ db, screener, log: log('risk') }),
  },
);
```

(`screener` is now defined before the filler: keep the `startScreening` block from Task 4 directly after `connect()`.)

- [ ] **Step 4: Run the tests again**

Run: `bun test services/risk services/filler/src/filler.test.ts`
Expected: PASS.

- [ ] **Step 5: Check**

Run: `bun run lint && bun run typecheck`
Expected: clean.

### Task 6: Keeper risk controls

**Files:**
- Modify: `services/keeper/src/keeper.ts`:
  - `KeeperConfig` (lines 77-82)
  - the class fields and constructor (lines 86-98)
  - the `evaluate` call in `tick()` (line 118)
  - the start of `evaluate()` (lines 145-154) and the amount cap (after line 177, `if (amount > remaining) amount = remaining;`)
- Modify: `services/risk/src/hook.ts` (append), `services/worker/src/main.ts` (the `new Keeper(…)` call)
- Test: `services/keeper/src/keeper-risk.test.ts` (new), `services/risk/src/risk-db.test.ts` (append)

**Interfaces:**
- Consumes: `capLeft`, `EscrowReads`, `viemEscrowReads`, `isBlocked`, `parseBlocked`, `isHeld` (Task 2); `accounts.lastCountry` (Task 1).
- Produces:
  - `type KeeperRisk = { held(accountId: string): Promise<boolean>; capLeft(account: { id: string; address: string; createdAt: Date }, at: Date): Promise<bigint>; countryBlocked(country: string | null): boolean }`
  - `KeeperConfig.risk?: KeeperRisk`
  - New decisions: `'skip: reloads on hold'`, `'skip: region blocked'`.
  - `keeperRisk(o: { db: Db; escrow: EscrowReads; blocked: ReadonlySet<string> }): KeeperRisk-shaped` (in `@zelto/risk-ops`).

- [ ] **Step 1: Write the failing tests**

`services/keeper/src/keeper-risk.test.ts`:

```ts
import { afterAll, beforeAll, beforeEach, expect, test } from 'bun:test';
import { accounts, autoreloadPolicies, autoreloadRuns, cards } from '@zelto/db';
import { testDb } from '@zelto/db/testing';
import { asc } from 'drizzle-orm';
import { getAddress, keccak256, toHex } from 'viem';
import { Keeper, type KeeperRisk } from './keeper';

const NOW = new Date('2026-12-10T12:00:00Z');
const at = (b: string) => getAddress(`0x${b.repeat(20)}`);
let db: Awaited<ReturnType<typeof testDb>>;
beforeAll(async () => {
  db = await testDb();
});
afterAll(async () => {
  await db.close();
});
beforeEach(async () => {
  await db.reset();
});

/** One active auto-reload: floor $50, target $150, at most $150 per reload; the card holds $10. */
async function policy(lastCountry: string | null = null) {
  const [a] = await db.db.insert(accounts).values({ address: at('b2'), lastCountry }).returning();
  const [c] = await db.db
    .insert(cards)
    .values({
      accountId: a?.id as string,
      provider: 'izipay',
      providerCardId: 'card_k1',
      cardRef: keccak256(toHex('k1')),
      salt: '0x01',
      status: 'issued',
    })
    .returning();
  await db.db.insert(autoreloadPolicies).values({
    accountId: a?.id as string,
    cardId: c?.id as string,
    floor: '50',
    target: '150',
    dailyCap: '300',
    maxPerReload: '150',
    expiresAt: new Date(NOW.getTime() + 30 * 86_400_000),
    permissionId: '0x5a17a710',
    keyNonce: 0,
    sessionKeyAddr: at('5e'),
  });
}

function keeper(risk?: KeeperRisk) {
  const reads: Record<string, () => unknown> = {
    remaining: () => 1_000_000_000n,
    quote: () => [3_000_000n, 1_500_000n, 104_500_000n],
    balanceOf: () => 0n, // not enough USDC: the keeper records the amount and stops before building an operation
  };
  return new Keeper(
    {
      db: db.db,
      izipay: { getCard: async () => ({ balanceUsd: '10.00' }) } as never,
      publicClient: {
        readContract: async ({ functionName }: { functionName: string }) => reads[functionName]?.(),
      } as never,
      bundler: {
        name: 'unused',
        send: async () => {
          throw new Error('no operation expected');
        },
      } as never,
      secret: new Uint8Array(32).fill(9),
      contracts: { reloadEscrow: at('e1'), usdc: at('a1'), autoReloadPolicy: at('a7') },
    },
    { now: () => NOW, risk },
  );
}
const decisions = async () =>
  (await db.db.select().from(autoreloadRuns).orderBy(asc(autoreloadRuns.id))).map(
    (r) => `${r.decision}${r.amountUsd ? ` ${r.amountUsd}` : ''}`,
  );
const allow = (o: Partial<KeeperRisk> = {}): KeeperRisk => ({
  held: async () => false,
  capLeft: async () => 1_000_000_000n,
  countryBlocked: () => false,
  ...o,
});

test('without risk controls: the target gap ($140)', async () => {
  await policy();
  await keeper().tick();
  expect(await decisions()).toEqual(['skip: insufficient account balance 140.000000']);
});

test('a held account is skipped and the skip is logged', async () => {
  await policy();
  await keeper(allow({ held: async () => true })).tick();
  expect(await decisions()).toEqual(['skip: reloads on hold']);
});

test('an account last seen from a blocked country is skipped', async () => {
  await policy('IR');
  await keeper(allow({ countryBlocked: (c) => c === 'IR' })).tick();
  expect(await decisions()).toEqual(['skip: region blocked']);
});

test('the amount is capped by capLeft; nothing left means below the minimum', async () => {
  await policy();
  await keeper(allow({ capLeft: async () => 100_000_000n })).tick();
  await keeper(allow({ capLeft: async () => 0n })).tick();
  expect(await decisions()).toEqual([
    'skip: insufficient account balance 100.000000',
    'skip: below minimum reload 0.000000',
  ]);
});
```

Append to `services/risk/src/risk-db.test.ts` (and add `keeperRisk` to the `./hook` import):

```ts
describe('keeper risk', () => {
  test('held, capLeft (new-account cap) and blocked country', async () => {
    const a = await account();
    const risk = keeperRisk({
      db: db.db,
      escrow: { perAccountDay: async () => 1_000_000_000n, accountDayTotal: async () => 0n },
      blocked: new Set(['IR']),
    });
    expect(await risk.held(a.id)).toBe(false);
    await order(a.id, '200.000000', 'filled', new Date());
    expect(await risk.capLeft(a, new Date())).toBe(50_000_000n);
    expect(risk.countryBlocked('IR')).toBe(true);
    expect(risk.countryBlocked('US')).toBe(false);
    expect(risk.countryBlocked(null)).toBe(false);
  });
});
```

- [ ] **Step 2: Run them and see them fail**

Run: `bun test services/keeper services/risk/src/risk-db.test.ts`
Expected: FAIL.
- `keeper-risk.test.ts`: `KeeperRisk` is not exported. At runtime the held, blocked and cap tests still record
  `skip: insufficient account balance 140.000000`.
- `risk-db.test.ts`: `keeperRisk` is not exported.

- [ ] **Step 3: Implement**

In `services/keeper/src/keeper.ts`:
- Add `accounts` to the `@zelto/db` import if it is not already there (it is, line 12).
- Replace `KeeperConfig` with:

```ts
/** Risk controls (M9a): reload holds, the new-account / escrow day cap, the account's last country. */
export type KeeperRisk = {
  held(accountId: string): Promise<boolean>;
  capLeft(account: { id: string; address: string; createdAt: Date }, at: Date): Promise<bigint>;
  countryBlocked(country: string | null): boolean;
};

export type KeeperConfig = {
  /** Smallest reload worth opening (the escrow minimum), USDC base units. Default $5. */
  minReload?: bigint;
  now?: () => Date;
  log?: (msg: string) => void;
  risk?: KeeperRisk;
};
```

- Add the field `private readonly risk?: KeeperRisk;` and, in the constructor, `this.risk = cfg.risk;`.
- In `tick()`, change `d = await this.evaluate(p, a.address as Address, c);` to `d = await this.evaluate(p, a, c);`.
- Change the start of `evaluate` to:

```ts
  private async evaluate(
    p: typeof autoreloadPolicies.$inferSelect,
    a: typeof accounts.$inferSelect,
    c: typeof cards.$inferSelect,
  ): Promise<Decision> {
    const account = a.address as Address;
    const skip = async (decision: string, x: Parameters<Keeper['record']>[2] = {}) => {
      await this.record(p.accountId, decision, x);
      return { account, decision };
    };
    if (this.risk) {
      if (await this.risk.held(a.id)) return skip('skip: reloads on hold');
      if (this.risk.countryBlocked(a.lastCountry)) return skip('skip: region blocked', { note: a.lastCountry ?? '' });
    }
    if (c.status !== 'issued') return skip('skip: card not active', { note: c.status });
```

- After `if (amount > remaining) amount = remaining;`, add:

```ts
    if (this.risk) {
      const left = await this.risk.capLeft(a, this.now());
      if (amount > left) amount = left;
    }
```

Append to `services/risk/src/hook.ts`:
- Merge `capLeft, type EscrowReads, isBlocked` into the existing `@zelto/risk` import.
- Then append:

```ts
/** keeper: held -> skip; last_country blocked -> skip; amount capped by capLeft. */
export function keeperRisk(o: { db: Db; escrow: EscrowReads; blocked: ReadonlySet<string> }) {
  return {
    held: (accountId: string) => isHeld(o.db, accountId),
    capLeft: (a: { id: string; address: string; createdAt: Date }, at: Date) =>
      capLeft({ db: o.db, escrow: o.escrow }, a, at),
    countryBlocked: (country: string | null) => isBlocked(o.blocked, country),
  };
}
```

In `services/worker/src/main.ts`:
- Import `parseBlocked, viemEscrowReads` from `@zelto/risk` and `keeperRisk` from `@zelto/risk-ops`.
- Change the keeper's config argument `{ log: log('keeper') }` to:

```ts
  {
    log: log('keeper'),
    risk: keeperRisk({
      db,
      escrow: viemEscrowReads(publicClient, d.reloadEscrow),
      blocked: parseBlocked(env.RISK_BLOCKED_COUNTRIES),
    }),
  },
```

- [ ] **Step 4: Run the tests again**

Run: `bun test services/keeper services/risk`
Expected: PASS.

- [ ] **Step 5: Check**

Run: `bun run lint && bun run typecheck`
Expected: clean.

### Task 7: API: client IP, `TRUST_PROXY`, last country, geo at startup

**Files:**
- Create: `services/api/src/risk.ts`, `services/api/src/risk.test.ts`
- Modify:
  - `services/api/package.json` (dependencies)
  - `services/api/src/trpc.ts`: `ApiServices` lines 10-28, `Context` lines 30-36, `authedSvc` line 51
  - `services/api/src/app.ts`: `AppOptions` lines 11-20, `createContext` lines 53-61
  - `services/api/src/main.ts`: header lines 1-22, imports, `webServices()` return, `createApp` options
  - `services/api/src/index.ts`

**Interfaces:**
- Consumes: `openGeo`, `parseBlocked`, `isBlocked`, `isHeld`, `logEvent`, `capLeft`, `viemEscrowReads`, `formatUsd` (Task 2); `accounts.lastCountry/lastSeenAt` (Task 1).
- Produces (in `services/api/src/risk.ts`, re-exported from `@zelto/api`):
  - `type RiskServices = { country: (ip: string | null) => string | null; blocked: ReadonlySet<string> }`
  - `clientIp(headers: Headers, trustProxy: boolean): string | null`
  - `countryOf(svc: ApiServices, ip: string | null | undefined): string | null`
  - `regionBlocked(svc: ApiServices, ip: string | null | undefined): boolean`
  - `assertAllowed(ctx, acct: { id: string }, place: string): Promise<void>`
  - `reloadCapLeft(ctx, acct: CapAccount, at: Date): Promise<bigint>`
  - `touchSeen(db: Db, address: Address, country: string | null, now: Date): Promise<void>`
  - `PAUSED_MESSAGE`, `REGION_MESSAGE`, `capMessage(left: bigint): string`
- Produces (elsewhere): `ApiServices.risk?: RiskServices`, `Context.ip?: string | null`, `AppOptions.trustProxy?: boolean`.

- [ ] **Step 1: Write the failing test**

`services/api/src/risk.test.ts`:

```ts
import { describe, expect, test } from 'bun:test';
import { capMessage, clientIp, PAUSED_MESSAGE, REGION_MESSAGE } from './risk';

const h = (ip?: string) => new Headers(ip === undefined ? {} : { 'x-real-ip': ip });

describe('client IP', () => {
  test('X-Real-IP only behind the trusted proxy, and only a well-formed IP', () => {
    expect(clientIp(h('203.0.113.7'), true)).toBe('203.0.113.7');
    expect(clientIp(h(' 2001:db8::1 '), true)).toBe('2001:db8::1');
    expect(clientIp(h('203.0.113.7'), false)).toBeNull();
    expect(clientIp(h('evil, 1.2.3.4'), true)).toBeNull();
    expect(clientIp(h(), true)).toBeNull();
  });
  test('the user-facing messages are the approved copy', () => {
    expect(PAUSED_MESSAGE).toBe('Reloads are paused on this account. Contact Zelto support.');
    expect(REGION_MESSAGE).toBe("Card ordering and reloads aren't available in your region.");
    expect(capMessage(250_000_000n)).toBe('You can reload $250.00 more today.');
  });
});
```

Add `"@zelto/risk": "workspace:*"` to `services/api/package.json` `dependencies`, and run `bun install`.

- [ ] **Step 2: Run it and see it fail**

Run: `bun test services/api/src/risk.test.ts`
Expected: FAIL. Cannot find module `./risk`.

- [ ] **Step 3: Implement**

`services/api/src/risk.ts`:

```ts
/**
 * Risk controls in the API (M9a, backend spec §8): reload holds, the new-account cap and the region check by client
 * IP. The client IP is nginx's X-Real-IP, trusted only with TRUST_PROXY=1 (the app port is bound to 127.0.0.1 behind
 * nginx); otherwise the IP is unknown and the region check allows.
 */
import { isIP } from 'node:net';
import { TRPCError } from '@trpc/server';
import { accounts, type Db } from '@zelto/db';
import { type CapAccount, capLeft, formatUsd, isBlocked, isHeld, logEvent, viemEscrowReads } from '@zelto/risk';
import { and, eq, isNull, lt, or } from 'drizzle-orm';
import { type Address, getAddress } from 'viem';
import type { ApiServices } from './trpc';

export const PAUSED_MESSAGE = 'Reloads are paused on this account. Contact Zelto support.';
export const REGION_MESSAGE = "Card ordering and reloads aren't available in your region.";
export const capMessage = (left: bigint) => `You can reload $${formatUsd(left)} more today.`;
const SEEN_EVERY_MS = 60_000;

/** IP -> ISO country and the blocked set (RISK_BLOCKED_COUNTRIES). */
export type RiskServices = {
  country: (ip: string | null) => string | null;
  blocked: ReadonlySet<string>;
};

type RiskCtx = { auth: { db: Db }; svc: ApiServices; ip?: string | null };

export function clientIp(headers: Headers, trustProxy: boolean): string | null {
  if (!trustProxy) return null;
  const v = headers.get('x-real-ip')?.trim();
  return v && isIP(v) ? v : null;
}

export const countryOf = (svc: ApiServices, ip: string | null | undefined): string | null =>
  svc.risk?.country(ip ?? null) ?? null;

export const regionBlocked = (svc: ApiServices, ip: string | null | undefined): boolean =>
  !!svc.risk && isBlocked(svc.risk.blocked, countryOf(svc, ip));

/** FORBIDDEN when the account is on hold, or when the request comes from a blocked country (logged as geo/refused). */
export async function assertAllowed(ctx: RiskCtx, acct: { id: string }, place: string): Promise<void> {
  if (await isHeld(ctx.auth.db, acct.id)) throw new TRPCError({ code: 'FORBIDDEN', message: PAUSED_MESSAGE });
  const country = countryOf(ctx.svc, ctx.ip);
  if (ctx.svc.risk && isBlocked(ctx.svc.risk.blocked, country)) {
    await logEvent(ctx.auth.db, { accountId: acct.id, kind: 'geo', action: 'refused', detail: { place, country } });
    throw new TRPCError({ code: 'FORBIDDEN', message: REGION_MESSAGE });
  }
}

/** USDC base units the account may still reload today (escrow per-account day cap, new-account cap). */
export function reloadCapLeft(ctx: RiskCtx, acct: CapAccount, at: Date): Promise<bigint> {
  return capLeft(
    { db: ctx.auth.db, escrow: viemEscrowReads(ctx.svc.publicClient, ctx.svc.deployment.reloadEscrow) },
    acct,
    at,
  );
}

/** Last country and time, for the keeper's region check: one conditional UPDATE, at most once a minute. */
export async function touchSeen(db: Db, address: Address, country: string | null, now: Date): Promise<void> {
  await db
    .update(accounts)
    .set(country ? { lastSeenAt: now, lastCountry: country } : { lastSeenAt: now })
    .where(
      and(
        eq(accounts.address, getAddress(address)),
        or(isNull(accounts.lastSeenAt), lt(accounts.lastSeenAt, new Date(now.getTime() - SEEN_EVERY_MS))),
      ),
    );
}
```

In `services/api/src/trpc.ts`:
- Add `import { countryOf, type RiskServices, touchSeen } from './risk';`.
- Add to `ApiServices` after `relayerFloor`:

```ts
  /** Region check (M9a): IP -> country and the blocked countries. Without it every IP is allowed. */
  risk?: RiskServices;
```

- Add to `Context`:

```ts
  /** Client IP (nginx X-Real-IP, only when the app trusts its proxy); null when unknown. */
  ip?: string | null;
```

- Replace the `authedSvc` line with:

```ts
export const authedSvc = authed.use(async ({ ctx, next }) => {
  const c = needSvc(ctx);
  // Last country and time for the keeper's region check (M9a); never fails the call.
  await touchSeen(c.auth.db, c.account, countryOf(c.svc, c.ip), c.auth.now?.() ?? new Date()).catch((e) =>
    console.error('[api] last seen:', e),
  );
  return next({ ctx: c });
});
```

In `services/api/src/app.ts`:
- Add `import { clientIp } from './risk';`.
- Add to `AppOptions`:

```ts
  /** Read the client IP from X-Real-IP (set by nginx). Only behind the proxy: TRUST_PROXY=1. */
  trustProxy?: boolean;
```

- In `createContext`, add `ip: clientIp(req.headers, opts.trustProxy ?? false),` to the returned object.

In `services/api/src/index.ts`, add `export * from './risk';`.

In `services/api/src/main.ts`:
- Add to the header comment, under `Production (M8c):`:

```
 * Risk (M9a):
 *   TRUST_PROXY=1            read the client IP from nginx's X-Real-IP (compose sets it; the port is 127.0.0.1-only)
 *   RISK_GEO_DB              DB-IP Country Lite MMDB (bun run risk:geo-update; the image has it); required with
 *                            TRUST_PROXY=1, optional otherwise (no file: every IP is allowed)
 *   RISK_BLOCKED_COUNTRIES   default CU,IR,KP,SY,RU,BY
```

- Add `import { openGeo, parseBlocked } from '@zelto/risk';` and `import type { RiskServices } from './risk';`.
- After `const client = createPublicClient(…)`, add:

```ts
const trustProxy = env.TRUST_PROXY === '1';

/** Region check: DB-IP Country Lite at RISK_GEO_DB; its month is logged so a stale database is visible. */
async function riskServices(): Promise<RiskServices | undefined> {
  const path = env.RISK_GEO_DB;
  if (!path || !(await Bun.file(path).exists())) {
    if (trustProxy) throw new Error('TRUST_PROXY=1 needs RISK_GEO_DB (run bun run risk:geo-update)');
    return undefined;
  }
  const geo = await openGeo(path);
  const ageDays = (Date.now() - geo.builtAt.getTime()) / 86_400_000;
  console.log(
    `[api] IP geolocation by DB-IP: Country Lite ${geo.builtAt.toISOString().slice(0, 7)}${ageDays > 62 ? ' (over two months old: redeploy to refresh)' : ''}`,
  );
  return { country: geo.country, blocked: parseBlocked(env.RISK_BLOCKED_COUNTRIES) };
}
```

- In `webServices()`'s returned object, add `risk: await riskServices(),`.
- In the `createApp(…)` options, add `trustProxy,`.

- [ ] **Step 4: Run the test again**

Run: `bun test services/api`
Expected: PASS. The existing API tests are unchanged and `touchSeen` runs silently in them.

- [ ] **Step 5: Check**

Run: `bun run lint && bun run typecheck`
Expected: clean.

### Task 8: API enforcement (`card.create`, `reload.quote`, `reload.build`, `autoreload.build`, `account.balance`)

**Files:**
- Modify: `services/api/src/webapp.ts`:
  - imports (lines 7-59)
  - `account.balance` (lines 655-680)
  - `card.create` (lines 701-712)
  - `reload.quote` (lines 780-793)
  - `reload.build` (lines 795-804)
- Modify: `services/api/src/web-autoreload.ts` (imports lines 9-18; `build` lines 123-128)
- Test: `services/api/src/webapp.test.ts` (imports lines 1-37; `client()` lines 143-154; append a `describe`)

**Interfaces:**
- Consumes: `assertAllowed`, `reloadCapLeft`, `regionBlocked`, `capMessage` (Task 7); `isHeld`, `logEvent` (Task 2).
- Produces (API responses):
  - `reload.quote` → existing fields + `{ capLeft: string; held: boolean; blocked: boolean }`. `capLeft` is in USDC
    base units and is `'0'` when held.
  - `account.balance` → existing fields + `{ held: boolean; regionBlocked: boolean; capLeft: string | null }`.
    `capLeft` is `null` when the escrow cannot be read.
  - Errors:
    - FORBIDDEN `PAUSED_MESSAGE` and FORBIDDEN `REGION_MESSAGE`, from `card.create`, `reload.build` and
      `autoreload.build`.
    - BAD_REQUEST `capMessage(left)`, from `reload.build`.
  - Check order in `reload.build`: frozen → hold → region → card issued → quote → cap → USDC balance.

- [ ] **Step 1: Write the failing tests**

In `services/api/src/webapp.test.ts`:
- Add `riskEvents` to the `@zelto/db` import, and `import { logEvent, setHold } from '@zelto/risk';`.
- Replace `client()` with:

```ts
function client(token?: string, opts: { ip?: string; trustProxy?: boolean } = {}) {
  const app = createApp(auth, { services: svc, trustProxy: opts.trustProxy ?? true });
  const headers: Record<string, string> = {};
  if (token) headers.authorization = `Bearer ${token}`;
  if (opts.ip) headers['x-real-ip'] = opts.ip;
  return createTRPCClient<AppRouter>({
    links: [
      httpLink({
        url: 'http://api.test/trpc',
        fetch: async (input, init) => app.fetch(new Request(input as RequestInfo, init as RequestInit)),
        headers,
      }),
    ],
  });
}
```

Append at the end of the file:

```ts
describe('M9a: risk controls', () => {
  const IR = '203.0.113.7';
  const US = '198.51.100.7';
  const PAUSED = 'FORBIDDEN: Reloads are paused on this account. Contact Zelto support.';
  const REGION = "FORBIDDEN: Card ordering and reloads aren't available in your region.";
  const msg = (p: Promise<unknown>) =>
    p.then(
      () => 'ok',
      (e) => (e instanceof TRPCClientError ? `${e.data?.code}: ${e.message}` : String(e)),
    );
  const hold = async (accountId: string) =>
    setHold(db.db, {
      accountId,
      reason: 'test',
      eventId: await logEvent(db.db, { accountId, kind: 'hold_set', action: 'hold', detail: {} }),
    });

  beforeEach(() => {
    svc.keeperSecret = new Uint8Array(32).fill(7);
    svc.risk = { country: (ip) => (ip === IR ? 'IR' : ip === US ? 'US' : null), blocked: new Set(['IR']) };
    chain.reads = {
      config: () => ESCROW_CONFIG,
      accountDayTotal: () => 0n,
      quote: ([a]) => [1_000_000n, 1_000_000n, (a as bigint) + 2_000_000n],
      balanceOf: () => 0n,
      numberOf: () => 0,
    };
  });

  test('a held account is refused a card, reloads and auto-reload; quote and balance say so', async () => {
    const { pk, accountId } = await seeded();
    await issuedCard(accountId);
    await hold(accountId);
    const me = client((await signIn(pk)).token);
    expect(await msg(me.card.create.mutate())).toBe(PAUSED);
    expect(await msg(me.reload.build.mutate({ amount: '20' }))).toBe(PAUSED);
    expect(await msg(me.autoreload.build.mutate({ ...DEFAULT_RULES }))).toBe(PAUSED);
    expect(await me.reload.quote.query({ amount: '20' })).toMatchObject({ held: true, capLeft: '0', blocked: false });
    expect(await me.account.balance.query()).toMatchObject({ held: true, regionBlocked: false, capLeft: '0' });
  });

  test('new account: refused above capLeft (logged); quote and balance report the cap; then the escrow cap', async () => {
    const { pk, accountId } = await seeded();
    await issuedCard(accountId);
    const me = client((await signIn(pk)).token);
    expect(await msg(me.reload.build.mutate({ amount: '300' }))).toBe(
      'BAD_REQUEST: You can reload $250.00 more today.',
    );
    const [ev] = await db.db.select().from(riskEvents).where(eq(riskEvents.kind, 'velocity'));
    expect(ev).toMatchObject({ accountId, action: 'refused' });
    expect(await me.reload.quote.query({ amount: '300' })).toMatchObject({
      capLeft: '250000000',
      held: false,
      blocked: false,
    });
    await db.db.insert(reloadOrders).values({
      id: 77n,
      accountId,
      cardRef: '0x01',
      amount: '100.000000',
      cost: '0',
      fee: '0',
      status: 'open',
      openedTx: '0x77',
      openedBlock: 1n,
      deadline: new Date(clock.getTime() + 900_000),
      createdAt: clock,
    });
    expect((await me.account.balance.query()).capLeft).toBe('150000000');
    // past the first 7 days only the escrow's per-account day cap applies
    await db.db
      .update(accounts)
      .set({ createdAt: new Date(clock.getTime() - 8 * 86_400_000) })
      .where(eq(accounts.id, accountId));
    chain.reads = { ...chain.reads, accountDayTotal: () => 900_000_000n };
    expect((await me.reload.quote.query({ amount: '20' })).capLeft).toBe('100000000');
    expect(await msg(me.reload.build.mutate({ amount: '150' }))).toBe(
      'BAD_REQUEST: You can reload $100.00 more today.',
    );
  });

  test('a blocked-country request is refused and logged; other and unknown IPs pass; the header needs TRUST_PROXY', async () => {
    const { pk, accountId } = await seeded();
    await issuedCard(accountId);
    const token = (await signIn(pk)).token;
    const fromIR = client(token, { ip: IR });
    expect(await msg(fromIR.card.create.mutate())).toBe(REGION);
    expect(await msg(fromIR.reload.build.mutate({ amount: '20' }))).toBe(REGION);
    expect(await msg(fromIR.autoreload.build.mutate({ ...DEFAULT_RULES }))).toBe(REGION);
    expect((await fromIR.reload.quote.query({ amount: '20' })).blocked).toBe(true);
    expect((await fromIR.account.balance.query()).regionBlocked).toBe(true);
    const geo = await db.db.select().from(riskEvents).where(eq(riskEvents.kind, 'geo'));
    expect(geo.map((e) => (e.detail as { place: string }).place).sort()).toEqual([
      'autoreload.build',
      'card.create',
      'reload.build',
    ]);
    expect((await client(token, { ip: US }).reload.quote.query({ amount: '20' })).blocked).toBe(false);
    expect((await client(token).reload.quote.query({ amount: '20' })).blocked).toBe(false);
    const untrusted = client(token, { ip: IR, trustProxy: false });
    expect((await untrusted.reload.quote.query({ amount: '20' })).blocked).toBe(false);
  });

  test('web-app calls record the last country at most once a minute', async () => {
    const { pk, accountId } = await seeded();
    const token = (await signIn(pk)).token;
    const last = async () => (await db.db.select().from(accounts).where(eq(accounts.id, accountId)))[0];
    await client(token, { ip: IR }).card.get.query();
    expect(await last()).toMatchObject({ lastCountry: 'IR', lastSeenAt: clock });
    await client(token, { ip: US }).card.get.query();
    expect((await last())?.lastCountry).toBe('IR'); // within the minute: unchanged
    clock = new Date(clock.getTime() + 61_000);
    await client(token, { ip: US }).card.get.query();
    expect((await last())?.lastCountry).toBe('US');
    clock = new Date(clock.getTime() + 61_000);
    await client(token).card.get.query(); // unknown IP: time only, the country stays
    expect(await last()).toMatchObject({ lastCountry: 'US', lastSeenAt: clock });
  });
});
```

- [ ] **Step 2: Run them and see them fail**

Run: `bun test services/api/src/webapp.test.ts`
Expected: the 3 enforcement tests FAIL:
- `card.create` with a hold returns a card, so the result is `ok` rather than `FORBIDDEN`.
- `reload.quote` lacks `held`, `capLeft` and `blocked`.
- `reload.build` of `300` reaches the balance check.

The last-seen test passes (Task 7). All earlier tests still pass.

- [ ] **Step 3: Implement**

In `services/api/src/webapp.ts`, add the imports:

```ts
import { isHeld, logEvent } from '@zelto/risk';
import { assertAllowed, capMessage, regionBlocked, reloadCapLeft } from './risk';
```

`account.balance`:
- Replace the `return { … }` block (after `const at = await chainTime(ctx.svc);`) with:

```ts
    const held = await isHeld(ctx.auth.db, acct.id);
    return {
      usdc: usdc.toString(),
      cardCents,
      /** Latest block time: cashback windows and refund deadlines are judged by the chain, not the device clock. */
      chainTime: at.toISOString(),
      pendingReloads: open.reduce((s, o) => s + parseUnits(o.amount, 6), 0n).toString(),
      frozen: acct.frozen,
      /** M9a: reload hold, request country blocked, USDC base units still reloadable today (null: unavailable). */
      held,
      regionBlocked: regionBlocked(ctx.svc, ctx.ip),
      capLeft: held ? '0' : await reloadCapLeft(ctx, acct, at).then(String, () => null),
    };
```

`card.create`: insert the check right after `const acct = await accountOf(db, ctx.account);`:

```ts
    await assertAllowed(ctx, acct, 'card.create');
```

`reload.quote`: replace the whole procedure with:

```ts
  quote: authedSvc.input(z.object({ amount: usd })).query(async ({ ctx, input }) => {
    const acct = await accountOf(ctx.auth.db, ctx.account);
    const [q, cfg, held, at] = await Promise.all([
      quoteOf(ctx.svc, input.amount),
      ctx.svc.publicClient.readContract({
        address: ctx.svc.deployment.reloadEscrow,
        abi: escrowAbi,
        functionName: 'config',
      }),
      isHeld(ctx.auth.db, acct.id),
      chainTime(ctx.svc),
    ]);
    return {
      ...str(q),
      min: cfg.minReload.toString(),
      max: cfg.perReload.toString(),
      timeoutS: Number(cfg.timeout),
      capLeft: (held ? 0n : await reloadCapLeft(ctx, acct, at)).toString(),
      held,
      blocked: regionBlocked(ctx.svc, ctx.ip),
    };
  }),
```

`reload.build`: after the frozen check, and before `const card = await cardOf(db, acct.id);`, add:

```ts
    await assertAllowed(ctx, acct, 'reload.build');
```

Then replace:

```ts
    const q = await quoteOf(ctx.svc, input.amount);
    if ((await usdcBalance(ctx.svc, ctx.account)) < q.total)
```

with:

```ts
    const q = await quoteOf(ctx.svc, input.amount);
    const left = await reloadCapLeft(ctx, acct, await chainTime(ctx.svc));
    if (q.amount > left) {
      await logEvent(db, {
        accountId: acct.id,
        kind: 'velocity',
        action: 'refused',
        detail: { place: 'reload.build', amount: q.amount.toString(), capLeft: left.toString() },
      });
      bad(capMessage(left));
    }
    if ((await usdcBalance(ctx.svc, ctx.account)) < q.total)
```

In `services/api/src/web-autoreload.ts`:
- Add `import { assertAllowed } from './risk';`.
- Directly after the frozen `throw` block (before `const card = await cardOf(db, acct.id);`), add:

```ts
      await assertAllowed(ctx, acct, 'autoreload.build');
```

- [ ] **Step 4: Run the tests again**

Run: `bun test services/api`
Expected: PASS. This includes the M8a/M8b tests: frozen still wins over hold (`reload.build` frozen → FORBIDDEN, as
before), and `autoreload.build` without a card is still BAD_REQUEST.

- [ ] **Step 5: Check**

Run: `bun run lint && bun run typecheck`
Expected: clean.

### Task 9: Dashboard: paused, region and cap copy, DB-IP credit

**Files:**
- Modify: `apps/web/src/dashboard/model.js` (after line 16 `unitsToCents`; `viewState` lines 59-82)
- Modify: `apps/web/src/dashboard/views.jsx` (line 4 import; line 29; line 35 `issuePanel`; line 41 quick reload; line 45 rule pill; line 59 status chip)
- Modify: `apps/web/src/dashboard/dialog.jsx` (line 4 import; reload form `!quote` block)
- Modify: `apps/web/src/dashboard/app.jsx` (line 8 import; line 73 quote; line 109 footer)
- Modify: `apps/web/scripts/dashboard-check.mjs` (line 4 import; before the final `console.log`; the final `console.log`)

**Interfaces:**
- Consumes: `account.balance` `{ held, regionBlocked, capLeft }` and `reload.quote` `{ capLeft, held, blocked }` (Task 8).
- Produces (in `model.js`):
  - `PAUSED_COPY`, `REGION_COPY`
  - `capLine(cents: number): string`
  - `reloadBlocker(s): string | null`
  - `quoteBlocker(q): string | null`
  - `viewState(...)` gains `held: boolean`, `regionBlocked: boolean`, `capLeft: number | null` (in cents).

- [ ] **Step 1: Write the failing checks**

In `apps/web/scripts/dashboard-check.mjs`:
- Change the import on line 4 to:

```js
import {activityFrom,amount,capLine,claimable,csv,decimalToCents,ordersFrom,PAUSED_COPY,quoteBlocker,REGION_COPY,reloadBlocker,rowsFor,rulesInput,unitsToCents,viewState,zeltoNumber} from '../src/dashboard/model.js';
```

- Insert before the final `console.log(…)`:

```js
// M9a: reload hold, region, today's cap (copy is fixed by the spec)
assert.equal(PAUSED_COPY,'Reloads are paused on this account. Contact Zelto support.');
assert.equal(REGION_COPY,"Card ordering and reloads aren't available in your region.");
assert.equal(reloadBlocker({held:true,regionBlocked:true}),PAUSED_COPY);
assert.equal(reloadBlocker({held:false,regionBlocked:true}),REGION_COPY);
assert.equal(reloadBlocker({held:false,regionBlocked:false}),null);
assert.equal(capLine(25000),'You can reload $250.00 more today');
const q={amount:'300000000',capLeft:'250000000',held:false,blocked:false};
assert.equal(quoteBlocker(q),'You can reload $250.00 more today.');
assert.equal(quoteBlocker({...q,amount:'250000000'}),null);
assert.equal(quoteBlocker({...q,held:true,capLeft:'0'}),PAUSED_COPY);
assert.equal(quoteBlocker({...q,amount:'5000000',blocked:true}),REGION_COPY);
const heldView=viewState({account:{},balance:{usdc:'0',cardCents:null,pendingReloads:'0',frozen:false,held:true,regionBlocked:false,capLeft:'0'},card:null,history:[],epochs:[]},now);
assert.equal(heldView.held,true);assert.equal(heldView.regionBlocked,false);assert.equal(heldView.capLeft,0);
assert.equal(bare.held,false);assert.equal(bare.regionBlocked,false);assert.equal(bare.capLeft,null);
```

- Change the final line to:

```js
console.log('Dashboard checks passed: amount input, unit rounding, API history -> activity and orders, cashback claimability, view state, filtering, CSV, payments, Zelto numbers, auto-reload limits, reload hold, region, today\'s cap.');
```

- [ ] **Step 2: Run it and see it fail**

Run: `bun run web:check`
Expected: FAIL in `dashboard-check.mjs` with `SyntaxError: The requested module '../src/dashboard/model.js' does not provide an export named 'capLine'`.

- [ ] **Step 3: Implement**

`apps/web/src/dashboard/model.js`, after the `unitsToCents` line:

```js
/** M9a copy (spec, verbatim). */
export const PAUSED_COPY = 'Reloads are paused on this account. Contact Zelto support.';
export const REGION_COPY = "Card ordering and reloads aren't available in your region.";
export const capLine = cents => `You can reload $${money(cents)} more today`;
/** Why reloads are unavailable right now (null: available). */
export const reloadBlocker = s => (s.held ? PAUSED_COPY : s.regionBlocked ? REGION_COPY : null);
/** A quote the account may not go ahead with: hold, region, over today's cap. */
export const quoteBlocker = q => (q.held ? PAUSED_COPY : q.blocked ? REGION_COPY : BigInt(q.amount) > BigInt(q.capLeft) ? `${capLine(unitsToCents(q.capLeft))}.` : null);
```

In `viewState`'s returned object, after `frozen: balance.frozen,`:

```js
    held: !!balance.held,
    regionBlocked: !!balance.regionBlocked,
    capLeft: balance.capLeft === null || balance.capLeft === undefined ? null : unitsToCents(balance.capLeft),
```

`apps/web/src/dashboard/views.jsx`:
- Line 4: `import {ACTIVITY_TYPES,REGION_COPY,money,reloadBlocker,rowsFor,shortAddress,zeltoNumber} from './model';`
- In `issuePanel`, replace `{!s.cardInfo&&<button className="pill-button primary" disabled={issuing} onClick={issueCard}>{issuing?'Issuing…':'Issue my card'} {I.plus}</button>}` with:

```jsx
{!s.cardInfo&&s.regionBlocked&&<p className="form-error">{REGION_COPY}</p>}{!s.cardInfo&&!s.regionBlocked&&<button className="pill-button primary" disabled={issuing} onClick={issueCard}>{issuing?'Issuing…':'Issue my card'} {I.plus}</button>}
```

- Replace `<button className="w2__qBtn" disabled={!hasCard} onClick={()=>open('reload')}>{I.plus} Reload card</button>` with:

```jsx
<button className="w2__qBtn" disabled={!hasCard||!!reloadBlocker(s)} onClick={()=>open('reload')}>{I.plus} Reload card</button>{reloadBlocker(s)&&<p className="form-error" role="status">{reloadBlocker(s)}</p>}
```

- Replace `<span>{arOn?'Auto-reload on':'Auto-reload off'}</span>` with `<span>{arOn?(s.held?'Auto-reload paused':'Auto-reload on'):'Auto-reload off'}</span>`.
- Replace `<span className="status-chip">{arOn?'On':ar?.expired?'Ended':'Off'}</span>` with `<span className="status-chip">{arOn?(s.held?'Paused':'On'):ar?.expired?'Ended':'Off'}</span>`.

`apps/web/src/dashboard/dialog.jsx`:
- Line 4: `import {capLine,money,reloadBlocker,shortAddress,unitsToCents,zeltoNumber} from './model';`
- Replace the reload form's `{!quote&&<>…</>}` block with (keep the U+2019 in "supplier’s"):

```jsx
{!quote&&<>{reloadBlocker(s)&&<p className="form-error" role="status">{reloadBlocker(s)}</p>}<label>Amount · USD<input name="amount" type="number" min="0.01" step="0.01" placeholder="0.00" required autoFocus/></label><p className="muted">Available account balance: {money(s.balance)} USDC.{s.capLeft!==null&&<> {capLine(s.capLeft)}.</>} The fee and the card supplier’s cost are shown before you confirm.</p></>}
```

`apps/web/src/dashboard/app.jsx`:
- Line 8: `import {amount,csv,fileBlob,money,quoteBlocker,rowsFor,rulesInput,viewState} from './model';`
- Line 73: replace `if(kind==='quote'){const a=amount(arg);setQuote({...(await query('reload.quote',{amount:a})),usd:a});}` with:

```jsx
if(kind==='quote'){const a=amount(arg);const q={...(await query('reload.quote',{amount:a})),usd:a};const why=quoteBlocker(q);if(why)throw new Error(why);setQuote(q);}
```

- Line 109: replace `<a href="/technology">Technology</a></nav></footer>` with:

```jsx
<a href="/technology">Technology</a></nav><a href="https://db-ip.com" rel="noopener">IP geolocation by DB-IP</a></footer>
```

- [ ] **Step 4: Run the checks again**

Run: `bun run web:check`
Expected: the dashboard build succeeds and the site check passes (a plain `<a href>` is not a remote load, and no
never-say words are used). The final line includes "reload hold, region, today's cap".

- [ ] **Step 5: Check**

Run: `bun run lint && bun run typecheck`
Expected: clean (the dashboard directory is excluded from biome; `dashboard-check.mjs` too).

### Task 10: Operator CLI and the geo download

**Files:**
- Create: `services/risk/src/cli.ts`, `services/risk/src/cli.test.ts`, `services/risk/src/geo-update.ts`, `services/risk/src/geo-update.test.ts`
- Modify: `services/risk/src/index.ts`, `package.json` (scripts)

**Interfaces:**
- Consumes: `listScreener`, `openHolds`, `setHold`, `clearHold`, `isHeld`, `logEvent`, `geoFromBuffer`, `Fetch` (Task 2).
- Produces:
  - `runRisk(argv: readonly string[], deps: { db: Db; screener: Screener; out: (line: string) => void }): Promise<number>`.
    Exit codes: 0 ok, 1 refused (unknown account, no open hold), 2 usage.
  - `geoUrl(month: string): string`
  - `downloadGeo(o: { fetch?: Fetch; now?: Date; path: string; log?: (m: string) => void }): Promise<{ month: string; bytes: number }>`
  - `GEO_DB_DEFAULT: string`
  - Root scripts `risk` and `risk:geo-update`.

- [ ] **Step 1: Write the failing tests**

`services/risk/src/cli.test.ts`:

```ts
import { afterAll, beforeAll, beforeEach, expect, test } from 'bun:test';
import { accounts, riskEvents, screenList } from '@zelto/db';
import { testDb } from '@zelto/db/testing';
import { listScreener } from '@zelto/risk';
import { asc } from 'drizzle-orm';
import { getAddress } from 'viem';
import { runRisk } from './cli';

const ALICE = getAddress(`0x${'a1'.repeat(20)}`);
let db: Awaited<ReturnType<typeof testDb>>;
beforeAll(async () => {
  db = await testDb();
});
afterAll(async () => {
  await db.close();
});
beforeEach(async () => {
  await db.reset();
});

const run = async (...argv: string[]) => {
  const out: string[] = [];
  const code = await runRisk(argv, { db: db.db, screener: listScreener(db.db), out: (l) => out.push(l) });
  return { code, out: out.join('\n') };
};

test('hold, holds, clear and check; every command but holds writes a risk_events row', async () => {
  await db.db.insert(accounts).values({ address: ALICE });
  expect(await run('--', 'hold', ALICE, '--note', 'support ticket 12')).toEqual({ code: 0, out: `on hold: ${ALICE}` });
  expect((await run('hold', ALICE, '--note', 'again')).out).toBe(`already on hold: ${ALICE}`);
  const holds = await run('holds');
  expect(holds.code).toBe(0);
  expect(holds.out).toContain(ALICE);
  expect(holds.out).toContain('operator: support ticket 12');
  expect(await run('clear', ALICE.toLowerCase(), '--note', 'documents checked')).toEqual({
    code: 0,
    out: `cleared: ${ALICE}`,
  });
  expect(await run('clear', ALICE, '--note', 'again')).toEqual({ code: 1, out: `no open hold for ${ALICE}` });
  expect((await run('holds')).out).toBe('no open holds');
  await db.db.insert(screenList).values({ address: ALICE.toLowerCase(), source: 'ofac', label: 'OFAC SDN: TEST' });
  expect((await run('check', ALICE)).out).toBe(`${ALICE}: listed on ofac (OFAC SDN: TEST)\naccount: not on hold`);
  const events = await db.db.select().from(riskEvents).orderBy(asc(riskEvents.id));
  expect(events.map((e) => `${e.kind}:${e.action}`)).toEqual([
    'hold_set:hold',
    'hold_set:hold',
    'hold_cleared:cleared',
    'check:refused',
  ]);
});

test('usage errors and unknown accounts change nothing', async () => {
  expect((await run('hold', ALICE)).code).toBe(2); // --note is required
  expect((await run('frobnicate')).code).toBe(2);
  expect((await run('hold', '0x1234', '--note', 'x')).code).toBe(2);
  expect(await run('hold', ALICE, '--note', 'x')).toEqual({ code: 1, out: `no Zelto account with address ${ALICE}` });
  expect((await run('check', ALICE)).out).toBe(`${ALICE}: not on any list\naccount: not a Zelto account`);
  expect((await db.db.select().from(riskEvents)).map((e) => e.kind)).toEqual(['check']);
});
```

`services/risk/src/geo-update.test.ts`:

```ts
import { expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { type Fetch, openGeo } from '@zelto/risk';
import { countryMmdb } from '@zelto/risk/testing';
import { downloadGeo, geoUrl } from './geo-update';

test("downloads this month's edition, falls back to last month on 404, writes a readable database", async () => {
  const dir = mkdtempSync(join(tmpdir(), 'zelto-geo-'));
  try {
    const gz = Bun.gzipSync(countryMmdb([{ cidr: '203.0.113.0/24', country: 'IR' }]));
    const asked: string[] = [];
    const fetch: Fetch = async (url) => {
      asked.push(url);
      return url.includes('2026-12') ? new Response('not yet', { status: 404 }) : new Response(gz);
    };
    const path = join(dir, 'geo.mmdb');
    const r = await downloadGeo({ fetch, now: new Date('2026-12-02T00:00:00Z'), path });
    expect(r.month).toBe('2026-11');
    expect(asked).toEqual([geoUrl('2026-12'), geoUrl('2026-11')]);
    expect(geoUrl('2026-11')).toBe('https://download.db-ip.com/free/dbip-country-lite-2026-11.mmdb.gz');
    expect((await openGeo(path)).country('203.0.113.9')).toBe('IR');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a server error or a missing edition fails the build', async () => {
  const path = join(tmpdir(), 'zelto-geo-never.mmdb');
  await expect(downloadGeo({ fetch: async () => new Response('x', { status: 500 }), path })).rejects.toThrow(
    /HTTP 500/,
  );
  await expect(downloadGeo({ fetch: async () => new Response('x', { status: 404 }), path })).rejects.toThrow(
    /no DB-IP Country Lite edition/,
  );
});
```

- [ ] **Step 2: Run them and see them fail**

Run: `bun test services/risk/src/cli.test.ts services/risk/src/geo-update.test.ts`
Expected: FAIL. Cannot find module `./cli` / `./geo-update`.

- [ ] **Step 3: Implement**

`services/risk/src/cli.ts`:

```ts
/**
 * Operator commands (M9a):
 *   bun run risk -- holds                           open holds with their reason and event
 *   bun run risk -- hold <address> --note "<why>"   put a reload hold on a Zelto account
 *   bun run risk -- clear <address> --note "<why>"  lift it
 *   bun run risk -- check <address>                 lists and hold status of an address
 * Hosted: docker compose -p zelto -f /opt/zelto/src/deploy/compose.yml exec app bun run risk -- <command>
 * hold, clear and check write a risk_events row; holds only reads. A refused command changes nothing.
 */
import { accounts, connect, type Db } from '@zelto/db';
import { clearHold, isHeld, listScreener, logEvent, openHolds, type Screener, setHold } from '@zelto/risk';
import { eq } from 'drizzle-orm';
import { getAddress, isAddress } from 'viem';

const USAGE =
  'usage: bun run risk -- holds | hold <address> --note "<why>" | clear <address> --note "<why>" | check <address>';

export async function runRisk(
  argv: readonly string[],
  deps: { db: Db; screener: Screener; out: (line: string) => void },
): Promise<number> {
  const args = argv[0] === '--' ? argv.slice(1) : [...argv];
  const [cmd, target] = args;
  const at = args.indexOf('--note');
  const note = at >= 0 ? args[at + 1]?.trim() : undefined;
  const usage = (why: string) => {
    deps.out(`${why}\n${USAGE}`);
    return 2;
  };

  if (cmd === 'holds') {
    const rows = await openHolds(deps.db);
    if (!rows.length) deps.out('no open holds');
    for (const h of rows)
      deps.out(`${h.address}  since ${h.since.toISOString()}  ${h.reason}  (event ${h.eventId ?? '-'})`);
    return 0;
  }
  if (cmd !== 'hold' && cmd !== 'clear' && cmd !== 'check') return usage(`unknown command: ${cmd ?? '(none)'}`);
  if (!target || !isAddress(target, { strict: false })) return usage('give a 0x address');
  if (cmd !== 'check' && !note) return usage(`${cmd} needs --note "<why>"`);
  const address = getAddress(target);
  const [acct] = await deps.db.select().from(accounts).where(eq(accounts.address, address));

  if (cmd === 'check') {
    const hits = await deps.screener.check([address]);
    for (const h of hits) deps.out(`${address}: listed on ${h.source} (${h.label})`);
    if (!hits.length) deps.out(`${address}: not on any list`);
    const held = acct ? await isHeld(deps.db, acct.id) : false;
    deps.out(acct ? (held ? 'account: on hold' : 'account: not on hold') : 'account: not a Zelto account');
    await logEvent(deps.db, {
      accountId: acct?.id ?? null,
      kind: 'check',
      action: hits.length ? 'refused' : 'allowed',
      detail: { address: address.toLowerCase(), lists: hits },
    });
    return 0;
  }
  if (!acct) {
    deps.out(`no Zelto account with address ${address}`);
    return 1;
  }
  if (cmd === 'hold') {
    const fresh = await deps.db.transaction(async (tx) => {
      const eventId = await logEvent(tx, {
        accountId: acct.id,
        kind: 'hold_set',
        action: 'hold',
        detail: { note, by: 'operator' },
      });
      return setHold(tx, { accountId: acct.id, reason: `operator: ${note}`, eventId });
    });
    deps.out(fresh ? `on hold: ${address}` : `already on hold: ${address}`);
    return 0;
  }
  const cleared = await deps.db.transaction(async (tx) => {
    const ok = await clearHold(tx, { accountId: acct.id, note: note as string });
    if (ok)
      await logEvent(tx, { accountId: acct.id, kind: 'hold_cleared', action: 'cleared', detail: { note, by: 'operator' } });
    return ok;
  });
  if (!cleared) {
    deps.out(`no open hold for ${address}`);
    return 1;
  }
  deps.out(`cleared: ${address}`);
  return 0;
}

if (import.meta.main) {
  const { db, close } = connect();
  try {
    process.exitCode = await runRisk(process.argv.slice(2), {
      db,
      screener: listScreener(db),
      out: (l) => console.log(l),
    });
  } finally {
    await close();
  }
}
```

The `hold` on an account that is already held still writes a `hold_set/hold` event, as a record of the operator's
intent. The test expects two `hold_set` rows.

`services/risk/src/geo-update.ts`:

```ts
/**
 * bun run risk:geo-update: downloads DB-IP's free "IP to Country Lite" MMDB (CC BY 4.0) for this month, or last
 * month's until this month's is published, checks it opens, and writes it to RISK_GEO_DB (default
 * data/dbip-country-lite.mmdb, git-ignored). The image runs it at build time; the API logs the month at startup.
 */
import { mkdir, rename } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { type Fetch, geoFromBuffer } from '@zelto/risk';

export const GEO_DB_DEFAULT = join(import.meta.dir, '..', '..', '..', 'data', 'dbip-country-lite.mmdb');
export const geoUrl = (month: string) => `https://download.db-ip.com/free/dbip-country-lite-${month}.mmdb.gz`;
const monthOf = (d: Date) => d.toISOString().slice(0, 7);
const previousMonth = (d: Date) => new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() - 1, 1));

export async function downloadGeo(o: {
  fetch?: Fetch;
  now?: Date;
  path: string;
  log?: (m: string) => void;
}): Promise<{ month: string; bytes: number }> {
  const get = o.fetch ?? fetch;
  const now = o.now ?? new Date();
  for (const d of [now, previousMonth(now)]) {
    const month = monthOf(d);
    const res = await get(geoUrl(month), { signal: AbortSignal.timeout(120_000) });
    if (res.status === 404) {
      o.log?.(`DB-IP Country Lite ${month} is not published yet`);
      continue;
    }
    if (!res.ok) throw new Error(`DB-IP Country Lite ${month}: HTTP ${res.status}`);
    const mmdb = Bun.gunzipSync(new Uint8Array(await res.arrayBuffer()));
    geoFromBuffer(Buffer.from(mmdb)); // throws if it is not a readable MaxMind DB
    await mkdir(dirname(o.path), { recursive: true });
    await Bun.write(`${o.path}.tmp`, mmdb);
    await rename(`${o.path}.tmp`, o.path);
    return { month, bytes: mmdb.length };
  }
  throw new Error('no DB-IP Country Lite edition for this month or last month');
}

if (import.meta.main) {
  const path = process.env.RISK_GEO_DB ?? GEO_DB_DEFAULT;
  const r = await downloadGeo({ path, log: (m) => console.log(`[risk] ${m}`) });
  console.log(`[risk] IP geolocation by DB-IP: Country Lite ${r.month} (${r.bytes} bytes) -> ${path}`);
}
```

Change `services/risk/src/index.ts` to:

```ts
export * from './cli';
export * from './geo-update';
export * from './hook';
export * from './jobs';
```

Root `package.json` `scripts`: add after `"smoke:live"`:

```json
    "risk": "bun run services/risk/src/cli.ts",
    "risk:geo-update": "bun run services/risk/src/geo-update.ts"
```

- [ ] **Step 4: Run the tests again**

Run: `bun test services/risk`
Expected: PASS. Then a smoke test on the local DB: `bun run risk -- holds` prints `no open holds` and exits 0 (it
needs `bun run db:up` and `bun run db:migrate`).

- [ ] **Step 5: Check**

Run: `bun run lint && bun run typecheck`
Expected: clean.

### Task 11: Filler chaos test (and the fill-already-on-chain fix)

**Files:**
- Create: `services/filler/src/chaos.test.ts`
- Modify: `services/filler/src/filler.ts` (`fill()`, lines 234-245)
- Test: `services/filler/src/filler.test.ts` (append one test)

**Interfaces:**
- Consumes:
  - `Filler`, `FillerConfig`, `EscrowWriter`, `InvoicePayer`, `sandboxPayer`, `issueCardFor`, `ingestIzipayWebhook` (filler).
  - From the mock: `createMock` with `statePath` and `timeoutMs`, and the `/__mock/faults` and `/__mock/webhook-url` endpoints.
  - `IzipayClient`, `IzipayConfig`, `Invoice`, `decimalToCents`, `centsToDecimal` (cards).
  - `connect` (db) and `TEST_DATABASE_URL` (db/testing).
- Produces:
  - Env knobs `CHAOS_SEED` and `CHAOS_RUNS` (default 100).
  - `fill()` now records `filled` with note `'fill seen on chain'` when `o.status === 'filled'`.

- [ ] **Step 1: Write the failing tests**

Append to `services/filler/src/filler.test.ts`:

```ts
test('a fill that landed before a crash is recorded, not sent again', async () => {
  const card = await issuedCard(ALICE);
  const id = await openOrder(card.cardRef, ALICE, 50);
  // the previous filler sent fill() and died before recording it; the indexer has since seen ReloadFilled
  await db.db.insert(cardTopups).values({ orderId: id, status: 'completed', cardId: card.cardId, providerTxId: 'tx_landed' });
  await db.db.update(reloadOrders).set({ status: 'filled' }).where(eq(reloadOrders.id, id));
  await filler().tick();
  expect(await topup(id)).toMatchObject({ status: 'filled', note: 'fill seen on chain' });
  expect(escrow.fills).toEqual([]);
});
```

`services/filler/src/chaos.test.ts`:

```ts
/**
 * Chaos test (backend spec §9, M9a). 100 reloads in sequence; each draws, from a seeded random source:
 * - one supplier fault: 500, 429, timeout, partial, no-invoice, dup-webhook (izipay mock), the supplier killed
 *   during the top-up request (restarted with its saved state), webhooks lost (dead webhook URL), or none;
 * - a filler crash point: requesting, invoiced, paying, paid, completed, or none. The instance is dropped (its
 *   database connection cut) and a new one continues from the database.
 * Then the clock passes the deadline and ticks settle. Every order must be filled or refunded (never open), with at
 * most one top-up POST, a final top-up step, and a card credited for a refunded order always in review.
 * A failure prints the seed and the order's step history.
 *   CHAOS_SEED=<n> bun test services/filler/src/chaos.test.ts    re-run one seed
 *   CHAOS_RUNS=<n>                                                fewer or more runs (default 100)
 * The seed fixes every run's fault, crash point and amount; socket timing (timeouts, the supplier restart) is real,
 * and the invariants must hold whichever way it falls.
 */
import { afterAll, beforeAll, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { centsToDecimal, decimalToCents, type Invoice, IzipayClient, type IzipayConfig } from '@zelto/cards';
import { accounts, cards, cardTopups, connect, reloadOrders } from '@zelto/db';
import { TEST_DATABASE_URL, testDb } from '@zelto/db/testing';
import { createMock } from '@zelto/izipay-mock';
import { eq } from 'drizzle-orm';
import { type Address, getAddress, type Hex, keccak256, toHex } from 'viem';
import { Filler } from './filler';
import { issueCardFor } from './issue';
import { type EscrowWriter, type InvoicePayer, sandboxPayer } from './ports';
import { ingestIzipayWebhook } from './webhook';

const KEY = 'izpk_test_chaos';
const SECRET = 'izps_test_chaos_secret';
const HOOK = 'whsec_test_chaos';
const RUNS = Number(process.env.CHAOS_RUNS ?? 100);
const SEED = Number(process.env.CHAOS_SEED ?? Math.floor(Math.random() * 2 ** 31));
const DEAD_HOOK = 'http://127.0.0.1:9/';

type MockFault = '500' | '429' | 'timeout' | 'partial' | 'no-invoice' | 'dup-webhook';
type Fault = MockFault | 'none' | 'supplier-killed' | 'webhooks-lost';
type Kill = 'requesting' | 'invoiced' | 'paying' | 'paid' | 'completed';
const MOCK_FAULTS: readonly MockFault[] = ['500', '429', 'timeout', 'partial', 'no-invoice', 'dup-webhook'];
const FAULTS: readonly Fault[] = ['none', ...MOCK_FAULTS, 'supplier-killed', 'webhooks-lost'];
const KILLS: readonly (Kill | null)[] = [null, 'requesting', 'invoiced', 'paying', 'paid', 'completed'];
const FINAL = ['filled', 'failed', 'review', 'skipped'];
type Run = { i: number; fault: Fault; kill: Kill | null; usd: number };
type Mock = ReturnType<typeof createMock>;

/** mulberry32: small and seedable. */
function rng(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
  };
}
const pick = <T>(r: () => number, xs: readonly T[]) => xs[Math.floor(r() * xs.length)] as T;
const msg = (e: unknown) => (e instanceof Error ? e.message : String(e));

let db: Awaited<ReturnType<typeof testDb>>;
let hookServer: ReturnType<typeof Bun.serve>;
let clock = new Date();

beforeAll(async () => {
  db = await testDb();
  hookServer = Bun.serve({
    port: 0,
    hostname: '127.0.0.1',
    fetch: async (req) => {
      const r = await ingestIzipayWebhook(db.db, HOOK, await req.text(), req.headers.get('x-izipay-signature'));
      return new Response(JSON.stringify(r), { status: r.ok ? 200 : 401 });
    },
  });
});
afterAll(async () => {
  hookServer.stop(true);
  await db.close();
});

/** The escrow as the chain enforces it: fill only an open order before its deadline; refund only after it. */
const strict: EscrowWriter = {
  async fill(id) {
    const [o] = await db.db.select().from(reloadOrders).where(eq(reloadOrders.id, id));
    if (o?.status !== 'open') throw new Error(`NotOpen(${id})`);
    if (clock.getTime() >= o.deadline.getTime()) throw new Error(`DeadlinePassed(${id})`);
    await db.db.update(reloadOrders).set({ status: 'filled' }).where(eq(reloadOrders.id, id));
    return `0xf111${id.toString(16).padStart(60, '0')}` as Hex;
  },
  async refund(id) {
    const [o] = await db.db.select().from(reloadOrders).where(eq(reloadOrders.id, id));
    if (o?.status !== 'open') throw new Error(`NotOpen(${id})`);
    if (clock.getTime() < o.deadline.getTime()) throw new Error(`DeadlineNotReached(${id})`);
    await db.db.update(reloadOrders).set({ status: 'refunded' }).where(eq(reloadOrders.id, id));
    return `0xdef0${id.toString(16).padStart(60, '0')}` as Hex;
  },
};

/** izipay client whose top-up can be interrupted: `during` runs with the request in flight, `after` once answered. */
class ChaosIzipay extends IzipayClient {
  constructor(
    cfg: IzipayConfig,
    private readonly hooks: { during?: () => void; after?: () => void },
  ) {
    super(cfg);
  }
  override async topup(cardId: string, amountUsd: string) {
    const pending = super.topup(cardId, amountUsd);
    this.hooks.during?.();
    const r = await pending;
    this.hooks.after?.();
    return r;
  }
}

const post = async (m: Mock, path: string, body: unknown) => {
  const r = await fetch(`${m.url}${path}`, { method: 'POST', body: JSON.stringify(body) });
  if (!r.ok) throw new Error(`mock ${path}: HTTP ${r.status}`);
};

async function waitFor(what: string, cond: () => Promise<boolean>) {
  for (let i = 0; i < 300; i++) {
    if (await cond()) return;
    await Bun.sleep(10);
  }
  throw new Error(`timed out waiting for ${what}`);
}

async function runOne(run: Run, dir: string): Promise<string> {
  const history: string[] = [];
  const logs: string[] = [];
  const mocks: Mock[] = [];
  const conns: ReturnType<typeof connect>[] = [];
  const statePath = join(dir, `izipay-${run.i}.json`);
  const startMock = (port = 0) => {
    const m = createMock({
      port,
      apiKey: KEY,
      apiSecret: SECRET,
      webhookUrl: `http://127.0.0.1:${hookServer.port}/`,
      webhookSecret: HOOK,
      stepDelayMs: 5,
      timeoutMs: 500,
      statePath,
    });
    mocks.push(m);
    return m;
  };
  let mock = startMock();
  const port = mock.server.port as number;
  const cfg: IzipayConfig = { baseUrl: `${mock.url}/api/v1`, apiKey: KEY, apiSecret: SECRET, sandbox: true, timeoutMs: 250 };
  const plain = new IzipayClient(cfg);
  let restarted = false;

  /** One filler "process": its own connection pool; `die()` cuts it without waiting (a crash). */
  const instance = (killAt: Kill | null) => {
    const conn = connect(TEST_DATABASE_URL);
    conns.push(conn);
    const self = { dead: false, filler: undefined as unknown as Filler };
    const die = (where: string) => {
      if (self.dead) return;
      self.dead = true;
      logs.push(`filler killed ${where}`);
      void conn.sql.end({ timeout: 0 });
      throw new Error(`filler killed ${where}`);
    };
    const izipay = new ChaosIzipay(cfg, {
      during:
        run.fault === 'supplier-killed' && !restarted
          ? () => {
              restarted = true;
              mock.stop(); // saves its state and closes the in-flight request
              mock = startMock(port);
              logs.push('supplier restarted mid top-up');
            }
          : undefined,
      after: killAt === 'requesting' ? () => die('with the top-up request answered but not recorded') : undefined,
    });
    const inner = sandboxPayer(izipay);
    const payer: InvoicePayer = {
      name: 'chaos',
      pay: async (invoice: Invoice) => {
        const r = await inner.pay(invoice);
        if (killAt === 'paying') die('after paying the invoice, before recording it');
        return r;
      },
    };
    const escrow: EscrowWriter = {
      fill: async (id, ref) => {
        const h = await strict.fill(id, ref);
        if (killAt === 'completed') die('after the fill transaction, before recording it');
        return h;
      },
      refund: (id) => strict.refund(id),
    };
    self.filler = new Filler(
      { db: conn.db, izipay, payer, escrow },
      { marginMs: 5 * 60_000, refundGraceMs: 0, now: () => clock, log: (m) => logs.push(m) },
    );
    return Object.assign(self, { die: (where: string) => { try { die(where); } catch {} } });
  };

  try {
    clock = new Date();
    const account = getAddress(keccak256(toHex(`chaos-${SEED}-${run.i}`)).slice(0, 42)) as Address;
    const card = await issueCardFor(
      { db: db.db, izipay: plain, payer: sandboxPayer(plain) },
      { account, email: 'chaos@relay.zelto.test' },
    );
    await waitFor(
      'card issued',
      async () => (await db.db.select().from(cards).where(eq(cards.id, card.cardId)))[0]?.status === 'issued',
    );
    const before = decimalToCents((await plain.getCard(card.providerCardId)).balanceUsd);

    const amountCents = BigInt(run.usd * 100);
    const [acct] = await db.db.select().from(accounts).where(eq(accounts.address, account));
    const id = 1n;
    await db.db.insert(reloadOrders).values({
      id,
      accountId: acct?.id as string,
      cardRef: card.cardRef,
      amount: centsToDecimal(amountCents),
      cost: centsToDecimal((amountCents * 310n + 9_999n) / 10_000n + 177n),
      fee: centsToDecimal((amountCents * 150n + 9_999n) / 10_000n),
      status: 'open',
      openedTx: keccak256(toHex(`chaos-open-${run.i}`)),
      openedBlock: 1n,
      deadline: new Date(clock.getTime() + 15 * 60_000),
      createdAt: clock,
    });

    if ((MOCK_FAULTS as readonly string[]).includes(run.fault)) await post(mock, '/__mock/faults', { faults: [run.fault] });
    if (run.fault === 'webhooks-lost') await post(mock, '/__mock/webhook-url', { url: DEAD_HOOK });

    const step = async () => (await db.db.select().from(cardTopups).where(eq(cardTopups.orderId, id)))[0];
    let current = instance(run.kill);
    const tick = async () => {
      if (current.dead) current = instance(null); // a new process continues from the database
      try {
        await current.filler.tick();
      } catch (e) {
        logs.push(`tick: ${msg(e)}`);
      }
      const s = (await step())?.status;
      if (s && history.at(-1) !== s) history.push(s);
      if (!current.dead && (run.kill === 'invoiced' || run.kill === 'paid') && s === run.kill)
        current.die(`after reaching ${s}`);
      return s;
    };

    // phase 1: work the order until its step is final or stops moving
    let unchanged = 0;
    let lastSeen: string | undefined;
    for (let n = 0; n < 150 && unchanged < 40; n++) {
      const s = await tick();
      if (s && FINAL.includes(s)) break;
      unchanged = s === lastSeen ? unchanged + 1 : 0;
      lastSeen = s;
      await Bun.sleep(15);
    }
    // phase 2: faults off, the clock past the deadline, ticks until the escrow settles
    await post(mock, '/__mock/faults', { faults: [] });
    clock = new Date(clock.getTime() + 16 * 60_000);
    for (let n = 0; n < 30; n++) {
      const s = await tick();
      const [o] = await db.db.select().from(reloadOrders).where(eq(reloadOrders.id, id));
      if (o?.status !== 'open' && s && FINAL.includes(s)) break;
      await Bun.sleep(15);
    }

    const [o] = await db.db.select().from(reloadOrders).where(eq(reloadOrders.id, id));
    const t = await step();
    const posts = mocks
      .flatMap((m) => m.state.requests)
      .filter((r) => r.method === 'POST' && r.path.endsWith(`/cards/${card.providerCardId}/topup`)).length;
    const after = decimalToCents((await new IzipayClient({ ...cfg, timeoutMs: 5_000 }).getCard(card.providerCardId)).balanceUsd);
    const credited = after > before;
    const problems: string[] = [];
    if (o?.status !== 'filled' && o?.status !== 'refunded') problems.push(`order is ${o?.status}`);
    if (posts > 1) problems.push(`${posts} top-up POSTs`);
    if (!t || !FINAL.includes(t.status)) problems.push(`top-up step ends at ${t?.status}`);
    if (o?.status === 'refunded' && credited && t?.status !== 'review')
      problems.push('card credited for a refunded order, but not in review');
    if (o?.status === 'filled' && !credited) problems.push('order filled but the card was not credited');
    if (problems.length)
      throw new Error(
        `chaos seed ${SEED} run ${run.i} (fault ${run.fault}, crash ${run.kill ?? 'none'}, $${run.usd}): ${problems.join('; ')}\n` +
          `  steps: ${history.join(' -> ')}\n  note: ${t?.note ?? ''}\n  log: ${logs.join(' | ')}`,
      );
    return `${o?.status}/${t?.status}`;
  } finally {
    mock.stop();
    await Promise.allSettled(conns.map((c) => c.sql.end({ timeout: 1 })));
  }
}

test(`chaos: ${RUNS} reloads with seeded supplier faults and filler crashes`, async () => {
  console.log(`[chaos] seed ${SEED} (re-run: CHAOS_SEED=${SEED} bun test services/filler/src/chaos.test.ts)`);
  const random = rng(SEED);
  const dir = mkdtempSync(join(tmpdir(), 'zelto-chaos-'));
  const tally: Record<string, number> = {};
  try {
    for (let i = 0; i < RUNS; i++) {
      const run: Run = { i, fault: pick(random, FAULTS), kill: pick(random, KILLS), usd: 20 + Math.floor(random() * 181) };
      await db.reset();
      const outcome = await runOne(run, dir);
      tally[outcome] = (tally[outcome] ?? 0) + 1;
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
  console.log(`[chaos] ${RUNS} runs: ${JSON.stringify(tally)}`);
  expect(Object.values(tally).reduce((a, b) => a + b, 0)).toBe(RUNS);
}, 600_000);
```

Notes for the executor:
- `instance().die` wraps the throwing `die` for use after a tick. Inside the wrappers, `die` throws, so the crashed
  instance does nothing more in that call. The cut connection refuses any later write.
- `issueCardFor` uses the shared `db.db`, and the escrow stand-in uses `db.db` too: the chain survives a filler crash.

- [ ] **Step 2: Run them and see them fail**

Run: `bun test services/filler/src/filler.test.ts -t "fill that landed"`
Expected: FAIL. `escrow.fills` has one entry and the step is `filled` without the note: today `fill()` sends again,
and `FakeEscrow` does not check status.

Run: `CHAOS_SEED=1 bun test services/filler/src/chaos.test.ts`
Expected: FAIL as soon as a run draws crash point `completed` with a fill that went through. The error is
`top-up step ends at completed`, with the seed and the steps
`claimed -> invoiced -> paid -> completed -> …`. If seed 1 draws no such run, use `CHAOS_RUNS=300`; it must find one.

- [ ] **Step 3: Implement the fix**

In `services/filler/src/filler.ts`, change `fill()` to:

```ts
  /** completed -> filled | review (credit landed but the fill missed the deadline) */
  private async fill(t: typeof cardTopups.$inferSelect, o: Order) {
    if (!t.providerTxId) return;
    // A fill sent by a filler that crashed before recording it: the chain (via the indexer) already shows it.
    if (o.status === 'filled') return this.set(o.id, { status: 'filled', note: 'fill seen on chain' });
    if (this.timeLeft(o) <= 0) {
      return this.set(o.id, {
        status: 'review',
        note: 'card credited but escrow deadline passed before fill',
      });
    }
    const hash = await this.deps.escrow.fill(o.id, keccak256(toHex(t.providerTxId)));
    await this.set(o.id, { status: 'filled', fillTx: hash });
    this.log(`order ${o.id}: filled in ${hash}`);
  }
```

- [ ] **Step 4: Run the tests again**

Run: `bun test services/filler`
Expected:
- PASS.
- The chaos test prints its seed and a tally such as `{"filled/filled":…,"refunded/review":…,"refunded/failed":…}`.
- It finishes well under the 600 s timeout: about 1-3 minutes locally.

If an invariant fails for a reason other than the fixed gap:
- Do not loosen the invariant.
- Re-run with the printed `CHAOS_SEED`, read the step history, and fix the filler (TDD: add a focused test to
  `filler.test.ts` first).
- Report it to the user.

- [ ] **Step 5: Check**

Run: `bun run lint && bun run typecheck`
Expected: clean. The CI `services` job runs `bun test services`, which includes the chaos test.

### Task 12: Admin-path scan and the Foundry attacker test

**Files:**
- Create: `scripts/lib/admin-paths.ts`, `scripts/lib/admin-paths.test.ts`, `scripts/admin-paths.ts`, `contracts/admin-paths.json`, `contracts/test/AdminPaths.t.sol`
- Modify: `package.json` (scripts), `.github/workflows/ci.yml` (contracts job, after "Indexer event ABIs match the contracts")

**Interfaces:**
- Consumes:
  - The Foundry artifacts `contracts/out/<File>.sol/<Name>.json` (`abi`, `bytecode.object`).
  - `contracts/deployments/46630.json`.
  - From viem: `toFunctionSignature`.
- Produces:
  - `type FunctionReview = { access: string; moves: string; reason: string }`
  - `type ContractReview = { deployment: string | null; testnetOnly?: boolean; note?: string; functions: Record<string, FunctionReview> }`
  - `type AdminPaths = { contracts: Record<string, ContractReview>; external: Record<string, string> }`
  - `type Artifact = { name: string; source: string; abi: Abi; deployable: boolean }`
  - `stateChanging(abi: Abi): string[]`
  - `checkAdminPaths(paths: AdminPaths, artifacts: Artifact[], deployment: Record<string, unknown>): string[]`
  - Root script `check:admin-paths`.

- [ ] **Step 1: Write the failing tests**

`scripts/lib/admin-paths.test.ts`:

```ts
import { expect, test } from 'bun:test';
import { parseAbi } from 'viem';
import { type AdminPaths, type Artifact, checkAdminPaths, stateChanging } from './admin-paths';

const escrowAbi = parseAbi([
  'function fill(uint256 id, bytes32 ref)',
  'function proposeConfig((uint128 a, uint64 b) c)',
  'function config() view returns (uint256)',
  'function leaf(uint256) pure returns (bytes32)',
]);
const artifacts: Artifact[] = [
  { name: 'Escrow', source: 'src/Escrow.sol', abi: escrowAbi, deployable: true },
  { name: 'IEscrow', source: 'src/interfaces/IEscrow.sol', abi: escrowAbi, deployable: false },
  { name: 'MockUSDC', source: 'src/test-tokens/MockUSDC.sol', abi: parseAbi(['function mint(address,uint256)']), deployable: true },
];
const review = { access: 'FILLER_ROLE', moves: 'to the immutable settlement', reason: 'only before the deadline' };
const good: AdminPaths = {
  contracts: {
    Escrow: {
      deployment: 'reloadEscrow',
      functions: {
        'fill(uint256,bytes32)': review,
        'proposeConfig((uint128,uint64))': { access: 'DEFAULT_ADMIN_ROLE', moves: 'nothing', reason: '48 h delay' },
      },
    },
    MockUSDC: {
      deployment: 'usdc',
      testnetOnly: true,
      functions: { 'mint(address,uint256)': { access: 'anyone', moves: 'nothing of users', reason: 'test token' } },
    },
  },
  external: { webAuthnValidator2: 'ZeroDev validator copy' },
};
const deployment = { chainId: 1, startBlock: 1, operator: '0x', reloadEscrow: '0x', usdc: '0x', webAuthnValidator2: '0x' };

test('state-changing signatures: canonical, no view/pure', () => {
  expect(stateChanging(escrowAbi)).toEqual(['fill(uint256,bytes32)', 'proposeConfig((uint128,uint64))']);
});

test('a complete review passes', () => {
  expect(checkAdminPaths(good, artifacts, deployment)).toEqual([]);
});

test('missing, stale, unreviewed, undeclared and untagged entries fail', () => {
  const bad: AdminPaths = structuredClone(good);
  delete bad.contracts.Escrow?.functions['fill(uint256,bytes32)'];
  (bad.contracts.Escrow as { functions: Record<string, unknown> }).functions['refund(uint256)'] = review;
  (bad.contracts.MockUSDC as { testnetOnly?: boolean }).testnetOnly = false;
  bad.contracts.Gone = { deployment: null, functions: {} };
  bad.external = {};
  const problems = checkAdminPaths(bad, artifacts, { ...deployment, burnRouter: '0x' });
  expect(problems).toEqual(
    expect.arrayContaining([
      'Escrow.fill(uint256,bytes32) is not reviewed in contracts/admin-paths.json',
      'Escrow.refund(uint256) is listed but not in the ABI (removed or renamed?)',
      'MockUSDC: a test token must be marked testnetOnly',
      'Gone is listed but has no deployable artifact in contracts/src',
      'deployment key burnRouter is not covered by contracts/admin-paths.json',
      'deployment key webAuthnValidator2 is not covered by contracts/admin-paths.json',
    ]),
  );
  const blank = structuredClone(good);
  (blank.contracts.Escrow as { functions: Record<string, { reason: string }> }).functions['fill(uint256,bytes32)'] = {
    ...review,
    reason: ' ',
  };
  expect(checkAdminPaths(blank, artifacts, deployment)).toEqual([
    'Escrow.fill(uint256,bytes32): access, moves and reason are all required',
  ]);
});

test('a deployable contract in src that is not listed fails', () => {
  const missing = structuredClone(good);
  delete missing.contracts.MockUSDC;
  expect(checkAdminPaths(missing, artifacts, deployment)).toEqual([
    'MockUSDC (src/test-tokens/MockUSDC.sol) is not in contracts/admin-paths.json',
    'deployment key usdc is not covered by contracts/admin-paths.json',
  ]);
});
```

`contracts/test/AdminPaths.t.sol`:

```solidity
// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {Test} from "forge-std/Test.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {BurnRouter} from "../src/BurnRouter.sol";
import {CashbackDistributor} from "../src/CashbackDistributor.sol";
import {FeeSplitter} from "../src/FeeSplitter.sol";
import {ReloadEscrow} from "../src/ReloadEscrow.sol";
import {ZELTStaking} from "../src/ZELTStaking.sol";
import {AutoReloadPolicy} from "../src/autoreload/AutoReloadPolicy.sol";
import {IModule} from "../src/autoreload/IKernelModules.sol";
import {SessionKeySigner} from "../src/autoreload/SessionKeySigner.sol";
import {IZeltSwapAdapter} from "../src/interfaces/IZeltSwapAdapter.sol";
import {MockBurnableToken, MockToken} from "./mocks/MockTokens.sol";
import {Merkle4} from "./utils/Merkle4.sol";

/// @notice The adapter an attacker holding the admin role would install: a tiny spot price, keeps the USDC.
contract StealingAdapter is IZeltSwapAdapter {
    address public immutable usdc;
    address public immutable zelt;
    address internal immutable thief;

    constructor(address usdc_, address zelt_, address thief_) {
        usdc = usdc_;
        zelt = zelt_;
        thief = thief_;
    }

    function spotOut(uint256) external pure returns (uint256) {
        return 1;
    }

    function swap(uint256 usdcIn, uint256, address) external returns (uint256) {
        IERC20(usdc).transferFrom(msg.sender, thief, usdcIn);
        return 0;
    }
}

/// @notice Spec §9 admin-path test (M9a). An attacker holds every role on every contract while open orders, a stake,
/// a posted cashback epoch and installed auto-reload modules are in place, and calls every privileged function.
/// Afterwards: each open order ended at its account (refund) or at the immutable settlement (fill before the deadline,
/// the only fill path); the stake is withdrawable only by its owner; the posted epoch still pays every leaf; the
/// modules still hold the account's own rules. What the roles reach is protocol money only: the unreserved cashback
/// pool and the burn share (recorded in contracts/admin-paths.json).
/// NumberRegistry and FeeSplitter have no privileged functions.
contract AdminPathsTest is Test {
    MockToken internal usdc;
    MockBurnableToken internal zelt;
    ReloadEscrow internal escrow;
    FeeSplitter internal splitter;
    CashbackDistributor internal distributor;
    ZELTStaking internal staking;
    BurnRouter internal burnRouter;
    AutoReloadPolicy internal policy;
    SessionKeySigner internal signer;

    address internal admin = makeAddr("admin");
    address internal attacker = makeAddr("attacker");
    address internal settlement = makeAddr("settlement");
    address internal treasury = makeAddr("treasury");
    address internal alice = makeAddr("alice");
    address internal bob = makeAddr("bob");
    address internal carol = makeAddr("carol");
    address internal dave = makeAddr("dave");

    bytes32 internal constant CARD = keccak256("card");
    bytes32 internal constant PERMISSION = bytes32(bytes4(0x5a17a710));
    uint256 internal constant START = 1_764_806_400;

    address[4] internal users;
    uint256[4] internal owed = [uint256(10e6), 20e6, 30e6, 40e6];
    bytes32[4] internal leaves;
    uint256 internal aliceOrder;
    uint256 internal bobOrder;
    uint256 internal bobBefore;

    function setUp() public {
        vm.warp(START);
        usdc = new MockToken("USD Coin", "USDC");
        zelt = new MockBurnableToken();
        distributor = new CashbackDistributor(usdc, admin, admin);
        staking = new ZELTStaking(
            usdc, address(distributor), admin, ZELTStaking.Tiers({tier1: 100e18, tier2: 1_000e18, tier3: 10_000e18})
        );
        burnRouter = new BurnRouter(usdc, admin, admin);
        splitter = new FeeSplitter(usdc, address(distributor), treasury, address(staking), address(burnRouter));
        escrow = new ReloadEscrow(
            usdc,
            settlement,
            address(splitter),
            admin,
            ReloadEscrow.Config({
                minReload: 5e6,
                perReload: 500e6,
                perAccountDay: 1_000e6,
                globalDay: 100_000e6,
                timeout: 1 hours,
                feeBps: 150,
                costBps: 310,
                costFlat: 1_770_000
            })
        );
        policy = new AutoReloadPolicy();
        signer = new SessionKeySigner();
        vm.startPrank(admin);
        staking.setZelt(zelt);
        burnRouter.setZelt(zelt);
        vm.stopPrank();

        // a cashback epoch posted and past its 24 h veto window
        users = [alice, bob, carol, dave];
        for (uint256 i; i < 4; i++) {
            leaves[i] = distributor.leaf(1, users[i], owed[i]);
        }
        usdc.mint(address(distributor), 1_000e6);
        vm.prank(admin);
        distributor.post(1, Merkle4.root(leaves), 100e6);
        vm.warp(START + 25 hours);

        // two open orders
        usdc.mint(alice, 1_000e6);
        usdc.mint(bob, 1_000e6);
        vm.startPrank(alice);
        usdc.approve(address(escrow), type(uint256).max);
        aliceOrder = escrow.open(CARD, 100e6, keccak256("alice-1"));
        vm.stopPrank();
        bobBefore = usdc.balanceOf(bob);
        vm.startPrank(bob);
        usdc.approve(address(escrow), type(uint256).max);
        bobOrder = escrow.open(CARD, 200e6, keccak256("bob-1"));
        vm.stopPrank();

        // a locked stake
        zelt.mint(alice, 1_000e18);
        vm.startPrank(alice);
        zelt.approve(address(staking), type(uint256).max);
        staking.stake(1_000e18, uint64(block.timestamp + 31 days));
        // auto-reload modules installed by alice's account
        policy.onInstall(
            abi.encodePacked(
                PERMISSION,
                abi.encode(
                    address(escrow),
                    CARD,
                    uint128(50e6),
                    uint128(150e6),
                    uint128(100e6),
                    uint128(250e6),
                    uint48(block.timestamp + 30 days)
                )
            )
        );
        signer.onInstall(abi.encodePacked(PERMISSION, makeAddr("session key")));
        vm.stopPrank();

        // the burn share waiting in the router
        usdc.mint(address(burnRouter), 50e6);

        // the attacker holds every role
        vm.startPrank(admin);
        escrow.grantRole(escrow.DEFAULT_ADMIN_ROLE(), attacker);
        escrow.grantRole(escrow.FILLER_ROLE(), attacker);
        escrow.grantRole(escrow.PAUSER_ROLE(), attacker);
        distributor.grantRole(distributor.DEFAULT_ADMIN_ROLE(), attacker);
        distributor.grantRole(distributor.PUBLISHER_ROLE(), attacker);
        staking.grantRole(staking.DEFAULT_ADMIN_ROLE(), attacker);
        burnRouter.grantRole(burnRouter.DEFAULT_ADMIN_ROLE(), attacker);
        burnRouter.grantRole(burnRouter.KEEPER_ROLE(), attacker);
        vm.stopPrank();
    }

    function test_attackerWithEveryRoleCannotTakeWhatUsersAreOwed() public {
        ReloadEscrow.Order memory a = escrow.orders(aliceOrder);

        vm.startPrank(attacker);
        // escrow: pause, fill one order (to the immutable settlement), queue the worst config the bounds allow
        escrow.pause();
        escrow.fill(aliceOrder, keccak256("attacker ref"));
        escrow.proposeConfig(
            ReloadEscrow.Config({
                minReload: 1,
                perReload: 1_000_000e6,
                perAccountDay: 1_000_000e6,
                globalDay: 1_000_000e6,
                timeout: 1 days,
                feeBps: 1_000,
                costBps: 1_000,
                costFlat: 100e6
            })
        );
        escrow.unpause();
        // cashback: the posted epoch is past its veto window; a new epoch can only use the unreserved pool
        vm.expectRevert(abi.encodeWithSelector(CashbackDistributor.NotVetoable.selector, 1));
        distributor.veto(1);
        uint256 pool = distributor.available();
        distributor.post(2, distributor.leaf(2, attacker, pool), pool);
        // staking and burn router: tokens are set once; tiers only behind the delay
        vm.expectRevert(ZELTStaking.ZeltAlreadySet.selector);
        staking.setZelt(IERC20(address(usdc)));
        staking.proposeTiers(ZELTStaking.Tiers({tier1: 1, tier2: 1, tier3: 1}));
        vm.expectRevert(BurnRouter.AlreadySet.selector);
        burnRouter.setZelt(IERC20(address(usdc)));
        burnRouter.setAdapter(new StealingAdapter(address(usdc), address(zelt), attacker));
        burnRouter.buyAndBurn(50e6, 0); // the burn share: protocol money
        // modules keep state per account: the attacker cannot remove alice's rules or session key
        vm.expectRevert(abi.encodeWithSelector(IModule.NotInitialized.selector, attacker));
        policy.onUninstall(abi.encodePacked(PERMISSION));
        vm.expectRevert(abi.encodeWithSelector(IModule.NotInitialized.selector, attacker));
        signer.onUninstall(abi.encodePacked(PERMISSION));
        // stakes: only their owner can withdraw
        vm.expectRevert(ZELTStaking.InsufficientStake.selector);
        staking.withdraw(1);
        vm.stopPrank();

        // the filled order went to the immutable settlement, its fee to the immutable fee recipient
        assertEq(uint8(escrow.orders(aliceOrder).status), uint8(ReloadEscrow.Status.Filled));
        assertEq(usdc.balanceOf(settlement), uint256(a.amount) + a.cost);
        assertEq(usdc.balanceOf(address(splitter)), a.fee);
        assertEq(escrow.settlement(), settlement);

        // after the deadline (and the config delay) the other open order refunds in full to its account
        vm.warp(block.timestamp + 48 hours);
        escrow.executeConfig();
        escrow.refund(bobOrder);
        assertEq(usdc.balanceOf(bob), bobBefore);
        assertEq(usdc.balanceOf(address(escrow)), 0);
        assertEq(escrow.openTotal(), 0);

        // the attacker's epoch only had the unreserved pool; epoch 1 still pays every leaf
        distributor.claim(2, attacker, pool, new bytes32[](0));
        for (uint256 i; i < 4; i++) {
            uint256 b = usdc.balanceOf(users[i]);
            distributor.claim(1, users[i], owed[i], Merkle4.proof(leaves, i));
            assertEq(usdc.balanceOf(users[i]), b + owed[i]);
        }
        assertEq(usdc.balanceOf(attacker), pool + 50e6); // protocol money only: pool + burn share

        // alice's modules are intact; her stake is hers once unlocked
        assertEq(policy.rules(PERMISSION, alice).cardRef, CARD);
        assertTrue(signer.isInitialized(alice));
        vm.warp(START + 25 hours + 31 days);
        vm.expectRevert(ZELTStaking.InsufficientStake.selector);
        vm.prank(attacker);
        staking.withdraw(1_000e18);
        vm.prank(alice);
        staking.withdraw(1_000e18);
        assertEq(zelt.balanceOf(alice), 1_000e18);
    }
}
```

- [ ] **Step 2: Run them and see them fail**

Run: `bun test scripts/lib/admin-paths.test.ts`
Expected: FAIL. Cannot find module `./admin-paths`.

Run: `cd contracts && forge test --match-contract AdminPathsTest -vv && cd ..`
Expected: it compiles and PASSES, because the contracts already have this property. This test guards it from now on.
- If a `vm.expectRevert` selector does not match (e.g. `NotVetoable` takes the epoch), fix the test to the contract's
  real error and keep the property being asserted.
- If an assertion about user funds fails, stop and report: that is a real finding.

- [ ] **Step 3: Implement**

`scripts/lib/admin-paths.ts`:

```ts
/**
 * Admin-path check (backend spec §9, M9a): every function that can change state, in every deployable contract under
 * contracts/src, must be reviewed in contracts/admin-paths.json (who can call it, what it can move, why). The
 * reviewed file is the manual-review record; this keeps it complete and current.
 */
import { type Abi, type AbiFunction, toFunctionSignature } from 'viem';

export type FunctionReview = { access: string; moves: string; reason: string };
export type ContractReview = {
  deployment: string | null;
  testnetOnly?: boolean;
  note?: string;
  functions: Record<string, FunctionReview>;
};
export type AdminPaths = { contracts: Record<string, ContractReview>; external: Record<string, string> };
export type Artifact = { name: string; source: string; abi: Abi; deployable: boolean };

/** Deployment record keys that are not contracts. */
export const NON_CONTRACT_KEYS = ['chainId', 'startBlock', 'operator'];

export const stateChanging = (abi: Abi): string[] =>
  abi
    .filter(
      (x): x is AbiFunction =>
        x.type === 'function' && x.stateMutability !== 'view' && x.stateMutability !== 'pure',
    )
    .map((f) => toFunctionSignature(f))
    .sort();

export function checkAdminPaths(
  paths: AdminPaths,
  artifacts: Artifact[],
  deployment: Record<string, unknown>,
): string[] {
  const problems: string[] = [];
  const deployable = new Map(artifacts.filter((a) => a.deployable).map((a) => [a.name, a]));
  for (const a of deployable.values())
    if (!paths.contracts[a.name]) problems.push(`${a.name} (${a.source}) is not in contracts/admin-paths.json`);
  const covered = new Set(Object.keys(paths.external));
  for (const [name, c] of Object.entries(paths.contracts)) {
    const a = deployable.get(name);
    if (!a) {
      problems.push(`${name} is listed but has no deployable artifact in contracts/src`);
      continue;
    }
    if (c.deployment) covered.add(c.deployment);
    if (a.source.includes('/test-tokens/') && !c.testnetOnly)
      problems.push(`${name}: a test token must be marked testnetOnly`);
    const actual = stateChanging(a.abi);
    for (const sig of actual) {
      const f = c.functions[sig];
      if (!f) problems.push(`${name}.${sig} is not reviewed in contracts/admin-paths.json`);
      else if (!f.access?.trim() || !f.moves?.trim() || !f.reason?.trim())
        problems.push(`${name}.${sig}: access, moves and reason are all required`);
    }
    for (const sig of Object.keys(c.functions))
      if (!actual.includes(sig)) problems.push(`${name}.${sig} is listed but not in the ABI (removed or renamed?)`);
  }
  for (const k of Object.keys(deployment))
    if (!NON_CONTRACT_KEYS.includes(k) && !covered.has(k))
      problems.push(`deployment key ${k} is not covered by contracts/admin-paths.json`);
  return problems;
}
```

`scripts/admin-paths.ts`:

```ts
/**
 * bun run check:admin-paths (CI, contracts job, after forge build): every state-changing function of every deployable
 * contract in contracts/src is reviewed in contracts/admin-paths.json, every deployed address is covered, test tokens
 * are marked testnet-only. contracts/test/AdminPaths.t.sol is the behavioural half (an attacker with every role).
 */
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { basename, join, relative } from 'node:path';
import type { Abi } from 'viem';
import { type AdminPaths, type Artifact, checkAdminPaths, stateChanging } from './lib/admin-paths';

const CONTRACTS = join(import.meta.dir, '..', 'contracts');
const sources: string[] = [];
const walk = (d: string) => {
  for (const f of readdirSync(d)) {
    const p = join(d, f);
    if (statSync(p).isDirectory()) walk(p);
    else if (f.endsWith('.sol')) sources.push(p);
  }
};
walk(join(CONTRACTS, 'src'));

const artifacts: Artifact[] = [];
for (const src of sources) {
  const dir = join(CONTRACTS, 'out', basename(src));
  for (const f of readdirSync(dir).filter((x) => x.endsWith('.json'))) {
    const j = JSON.parse(readFileSync(join(dir, f), 'utf8')) as { abi: Abi; bytecode?: { object?: string } };
    const code = j.bytecode?.object ?? '0x';
    artifacts.push({
      name: f.replace(/\.json$/, ''),
      source: relative(CONTRACTS, src).replaceAll('\\', '/'),
      abi: j.abi,
      deployable: code !== '0x' && code !== '',
    });
  }
}

const paths = JSON.parse(readFileSync(join(CONTRACTS, 'admin-paths.json'), 'utf8')) as AdminPaths;
const deployment = JSON.parse(readFileSync(join(CONTRACTS, 'deployments', '46630.json'), 'utf8')) as Record<
  string,
  unknown
>;
const problems = checkAdminPaths(paths, artifacts, deployment);
if (problems.length) {
  console.error(problems.join('\n'));
  console.error(`[admin-paths] ${problems.length} problem(s)`);
  process.exit(1);
}
const reviewed = artifacts.filter((a) => a.deployable);
const n = reviewed.reduce((s, a) => s + stateChanging(a.abi).length, 0);
console.log(`[admin-paths] ok: ${reviewed.length} contracts, ${n} state-changing functions reviewed`);
```

`contracts/admin-paths.json`. Its signatures are the canonical `toFunctionSignature` forms, checked against the
compiled ABIs:

```json
{
  "$comment": "Admin-path review (backend spec §9, M9a). Every state-changing function of every contract in contracts/src: who can call it, what it can move, why. Checked for completeness by bun run check:admin-paths; behaviour by contracts/test/AdminPaths.t.sol. Changing a contract means updating this file in the same change.",
  "contracts": {
    "ReloadEscrow": {
      "deployment": "reloadEscrow",
      "functions": {
        "open(bytes32,uint256,bytes32)": {
          "access": "anyone (the account itself)",
          "moves": "the caller's own USDC into escrow",
          "reason": "Pulls amount + cost + fee from msg.sender; per-reload, per-account and global day caps; stopped by pause."
        },
        "fill(uint256,bytes32)": {
          "access": "FILLER_ROLE",
          "moves": "to the immutable settlement (fee to the immutable fee recipient)",
          "reason": "Only an open order, only before its deadline; destinations are immutable."
        },
        "refund(uint256)": {
          "access": "anyone",
          "moves": "to the order's account",
          "reason": "Only an open order after its deadline; pays amount + cost + fee back and returns the day allowance."
        },
        "proposeConfig((uint128,uint128,uint128,uint128,uint64,uint16,uint16,uint128))": {
          "access": "DEFAULT_ADMIN_ROLE",
          "moves": "nothing",
          "reason": "Queues limits and fees behind a 48 h delay, bounded by MAX_FEE_BPS, MAX_COST_BPS, MAX_COST_FLAT, MIN/MAX_TIMEOUT; open orders keep their terms."
        },
        "executeConfig()": {
          "access": "anyone",
          "moves": "nothing",
          "reason": "Applies a queued config once its delay has passed."
        },
        "cancelConfig()": {
          "access": "DEFAULT_ADMIN_ROLE",
          "moves": "nothing",
          "reason": "Drops a queued config."
        },
        "pause()": {
          "access": "PAUSER_ROLE",
          "moves": "nothing",
          "reason": "Stops new orders only; fill and refund keep working."
        },
        "unpause()": {
          "access": "DEFAULT_ADMIN_ROLE",
          "moves": "nothing",
          "reason": "Allows new orders again."
        },
        "grantRole(bytes32,address)": {
          "access": "the role's admin (DEFAULT_ADMIN_ROLE)",
          "moves": "nothing",
          "reason": "Role management; no role can redirect an open order."
        },
        "revokeRole(bytes32,address)": {
          "access": "the role's admin (DEFAULT_ADMIN_ROLE)",
          "moves": "nothing",
          "reason": "Role management."
        },
        "renounceRole(bytes32,address)": {
          "access": "the role holder",
          "moves": "nothing",
          "reason": "Gives up one's own role."
        }
      }
    },
    "FeeSplitter": {
      "deployment": "feeSplitter",
      "functions": {
        "distribute()": {
          "access": "anyone",
          "moves": "protocol funds only",
          "reason": "Splits the splitter's USDC 80/10/5/5 to immutable recipients (cashback, treasury, staking, burn router)."
        }
      }
    },
    "CashbackDistributor": {
      "deployment": "cashbackDistributor",
      "functions": {
        "post(uint256,bytes32,uint256)": {
          "access": "PUBLISHER_ROLE",
          "moves": "nothing (reserves protocol pool money for an epoch)",
          "reason": "Only from available(): money already owed to posted epochs is reserved; claims start after the 24 h veto window."
        },
        "veto(uint256)": {
          "access": "DEFAULT_ADMIN_ROLE",
          "moves": "nothing",
          "reason": "Cancels a posted epoch only inside its 24 h window, before anyone can claim."
        },
        "claim(uint256,address,uint256,bytes32[])": {
          "access": "anyone",
          "moves": "to the leaf's account",
          "reason": "Pays the Merkle leaf amount to the account in the leaf, once per epoch."
        },
        "expire(uint256)": {
          "access": "anyone",
          "moves": "nothing (returns unclaimed amounts to the pool)",
          "reason": "Only 180 days after the epoch became claimable."
        },
        "grantRole(bytes32,address)": {
          "access": "the role's admin (DEFAULT_ADMIN_ROLE)",
          "moves": "nothing",
          "reason": "Role management."
        },
        "revokeRole(bytes32,address)": {
          "access": "the role's admin (DEFAULT_ADMIN_ROLE)",
          "moves": "nothing",
          "reason": "Role management."
        },
        "renounceRole(bytes32,address)": {
          "access": "the role holder",
          "moves": "nothing",
          "reason": "Gives up one's own role."
        }
      }
    },
    "NumberRegistry": {
      "deployment": "numberRegistry",
      "functions": {
        "register(uint256)": {
          "access": "anyone (the account itself)",
          "moves": "nothing",
          "reason": "Registers the caller's own Zelto number, once."
        }
      }
    },
    "ZELTStaking": {
      "deployment": "zeltStaking",
      "functions": {
        "setZelt(address)": {
          "access": "DEFAULT_ADMIN_ROLE",
          "moves": "nothing",
          "reason": "Once only (ZeltAlreadySet afterwards); cannot be USDC."
        },
        "stake(uint256,uint64)": {
          "access": "anyone (the staker)",
          "moves": "the caller's own ZELT into staking",
          "reason": "Adds to and locks the caller's own position."
        },
        "withdraw(uint256)": {
          "access": "anyone (the staker)",
          "moves": "to the staker (msg.sender) only",
          "reason": "The caller's own position, after its lock."
        },
        "forwardPerkFunds()": {
          "access": "anyone",
          "moves": "protocol funds only",
          "reason": "Sends the contract's USDC perk share to the immutable cashback distributor."
        },
        "proposeTiers((uint128,uint128,uint128))": {
          "access": "DEFAULT_ADMIN_ROLE",
          "moves": "nothing",
          "reason": "Tier thresholds behind a 48 h delay; changes cashback multipliers, not balances."
        },
        "executeTiers()": {
          "access": "anyone",
          "moves": "nothing",
          "reason": "Applies queued tiers once the delay has passed."
        },
        "cancelTiers()": {
          "access": "DEFAULT_ADMIN_ROLE",
          "moves": "nothing",
          "reason": "Drops queued tiers."
        },
        "grantRole(bytes32,address)": {
          "access": "the role's admin (DEFAULT_ADMIN_ROLE)",
          "moves": "nothing",
          "reason": "Role management."
        },
        "revokeRole(bytes32,address)": {
          "access": "the role's admin (DEFAULT_ADMIN_ROLE)",
          "moves": "nothing",
          "reason": "Role management."
        },
        "renounceRole(bytes32,address)": {
          "access": "the role holder",
          "moves": "nothing",
          "reason": "Gives up one's own role."
        }
      }
    },
    "BurnRouter": {
      "deployment": "burnRouter",
      "functions": {
        "setZelt(address)": {
          "access": "DEFAULT_ADMIN_ROLE",
          "moves": "nothing",
          "reason": "Once only; cannot be USDC."
        },
        "setAdapter(address)": {
          "access": "DEFAULT_ADMIN_ROLE",
          "moves": "protocol funds only (the burn share, through buyAndBurn)",
          "reason": "Once only. A malicious adapter set before the real one could take the router's burn share (AdminPaths.t.sol shows it); never user funds. Set it at ZELT graduation, then the admin key cannot change it."
        },
        "buyAndBurn(uint256,uint256)": {
          "access": "KEEPER_ROLE",
          "moves": "protocol funds only",
          "reason": "Swaps the router's USDC (5% of fees) for ZELT through the adapter and burns it; 2% impact floor."
        },
        "grantRole(bytes32,address)": {
          "access": "the role's admin (DEFAULT_ADMIN_ROLE)",
          "moves": "nothing",
          "reason": "Role management."
        },
        "revokeRole(bytes32,address)": {
          "access": "the role's admin (DEFAULT_ADMIN_ROLE)",
          "moves": "nothing",
          "reason": "Role management."
        },
        "renounceRole(bytes32,address)": {
          "access": "the role holder",
          "moves": "nothing",
          "reason": "Gives up one's own role."
        }
      }
    },
    "AutoReloadPolicy": {
      "deployment": "autoReloadPolicy",
      "functions": {
        "onInstall(bytes)": {
          "access": "account module (msg.sender is the account)",
          "moves": "nothing",
          "reason": "Stores rules under msg.sender only."
        },
        "onUninstall(bytes)": {
          "access": "account module (msg.sender is the account)",
          "moves": "nothing",
          "reason": "Deletes msg.sender's own rules only."
        },
        "checkUserOpPolicy(bytes32,(address,uint256,bytes,bytes,bytes32,uint256,bytes32,bytes,bytes))": {
          "access": "account module (msg.sender is the account)",
          "moves": "nothing",
          "reason": "Validation hook: allows only open() to the account's own card within its caps; updates msg.sender's own daily spend."
        }
      }
    },
    "SessionKeySigner": {
      "deployment": "sessionKeySigner",
      "functions": {
        "onInstall(bytes)": {
          "access": "account module (msg.sender is the account)",
          "moves": "nothing",
          "reason": "Stores a session key under msg.sender only."
        },
        "onUninstall(bytes)": {
          "access": "account module (msg.sender is the account)",
          "moves": "nothing",
          "reason": "Deletes msg.sender's own key only."
        },
        "checkUserOpSignature(bytes32,(address,uint256,bytes,bytes,bytes32,uint256,bytes32,bytes,bytes),bytes32)": {
          "access": "account module (msg.sender is the account)",
          "moves": "nothing",
          "reason": "Verifies the session key's signature for msg.sender's permission."
        }
      }
    },
    "UniswapV2Adapter": {
      "deployment": null,
      "note": "Mainnet only, deployed when ZELT graduates to its pool; not in the testnet deployment record.",
      "functions": {
        "swap(uint256,uint256,address)": {
          "access": "anyone",
          "moves": "the caller's own USDC (ZELT to the given recipient)",
          "reason": "Pulls usdcIn from the caller, swaps on the immutable pair, sends ZELT out; holds nothing between calls."
        }
      }
    },
    "MockUSDC": {
      "deployment": "usdc",
      "testnetOnly": true,
      "functions": {
        "approve(address,uint256)": {
          "access": "anyone (token holder)",
          "moves": "nothing (allowance only)",
          "reason": "ERC-20."
        },
        "transfer(address,uint256)": {
          "access": "anyone (token holder)",
          "moves": "the caller's own tokens",
          "reason": "ERC-20."
        },
        "transferFrom(address,address,uint256)": {
          "access": "anyone with an allowance",
          "moves": "the holder's tokens, within its allowance",
          "reason": "ERC-20."
        },
        "mint(address,uint256)": {
          "access": "anyone",
          "moves": "nothing of users' (mints new test tokens)",
          "reason": "Test token: refuses to deploy on Elysium mainnet; MAX_MINT per call."
        }
      }
    },
    "MockZELT": {
      "deployment": "zelt",
      "testnetOnly": true,
      "functions": {
        "approve(address,uint256)": {
          "access": "anyone (token holder)",
          "moves": "nothing (allowance only)",
          "reason": "ERC-20."
        },
        "transfer(address,uint256)": {
          "access": "anyone (token holder)",
          "moves": "the caller's own tokens",
          "reason": "ERC-20."
        },
        "transferFrom(address,address,uint256)": {
          "access": "anyone with an allowance",
          "moves": "the holder's tokens, within its allowance",
          "reason": "ERC-20."
        },
        "mint(address,uint256)": {
          "access": "anyone",
          "moves": "nothing of users' (mints new test tokens)",
          "reason": "Test token: refuses to deploy on Elysium mainnet; MAX_MINT per call."
        },
        "burn(uint256)": {
          "access": "the holder",
          "moves": "burns the caller's own tokens",
          "reason": "Burnable like the launchpad token."
        }
      }
    }
  },
  "external": {
    "webAuthnValidator2": "A second copy of ZeroDev's WebAuthn validator 0.0.3 (bun run deploy:validator2): no Zelto admin function; state keyed by the account."
  }
}
```

Root `package.json` scripts: add

```json
    "check:admin-paths": "bun test scripts/lib/admin-paths.test.ts && bun run scripts/admin-paths.ts"
```

`.github/workflows/ci.yml`, contracts job: after the "Indexer event ABIs match the contracts" step, add:

```yaml
      - name: Admin paths (every state-changing function reviewed in contracts/admin-paths.json)
        run: bun run check:admin-paths
```

The `forge test` step already runs `AdminPaths.t.sol`.

- [ ] **Step 4: Run the checks again**

Run: `cd contracts && forge build && forge test --match-contract AdminPathsTest && cd .. && bunx biome format --write contracts/admin-paths.json && bun run check:admin-paths`
Expected:
- the forge test PASSES;
- the bun test PASSES (4 tests);
- the scan prints `[admin-paths] ok: 11 contracts, 55 state-changing functions reviewed`. Use the numbers it prints:
  the count follows the compiled ABIs.

If the scan reports a signature mismatch: copy the exact signature it names from the compiled ABI, review the
function and add it. Never paste the list blindly.

- [ ] **Step 5: Check**

Run: `bun run contracts:coverage && bun run lint && bun run typecheck`
Expected: coverage gate still 100% on `src/`; lint (now formatting `contracts/admin-paths.json`) and typecheck clean.

### Task 13: End to end: `bun run test:local:m9a`

**Files:**
- Create: `scripts/m9a-e2e.ts`
- Modify: `scripts/lib/web-stack.ts` (`startWebStack` signature line 35; `createApp` services lines 117-140; `browserUser` lines 183-185)
- Modify: `apps/web/scripts/serve.ts` (line 13)
- Modify: `package.json` (scripts; dependencies), `.github/workflows/ci.yml` (e2e-local job, after the M8b step)

**Interfaces:**
- Consumes:
  - `startWebStack`, `browserUser`, `until`, `rpcCall` (web-stack).
  - `geoFromBuffer`, `parseBlocked`, `listScreener` (`@zelto/risk`), `countryMmdb` (`@zelto/risk/testing`),
    `screenNewDeposits` (`@zelto/risk-ops`).
  - The `risk` CLI (Task 10) and `AppRouter`, `RiskServices` (`@zelto/api`).
- Produces:
  - `startWebStack(name, { keeperSecret, manual?, trustProxy?: boolean, risk?: RiskServices })`
  - `browserUser(browser, origin, label, local, headers?: Record<string, string>)`
  - Root script `test:local:m9a`.

- [ ] **Step 1: Write the failing end-to-end script**

`scripts/m9a-e2e.ts`:

```ts
/**
 * M9a done-when: the risk controls end to end in a real browser, on the local clone of 46630.
 *   bun run test:local:m9a   (CI). Needs Postgres (docker compose up -d db; uses zelto_test) and Playwright's Chromium.
 *
 * 1. A creates an account and issues a card.
 * 2. A listed address L sends A 5 tUSDC; the screening pass holds A; the dashboard says reloads are paused.
 * 3. `bun run risk -- clear <A> --note …` lifts the hold.
 * 4. A, a new account, is shown "You can reload $250.00 more today" and refused a $300 reload (browser and API).
 * 5. B's requests come from a blocked-country IP (X-Real-IP behind TRUST_PROXY): the dashboard says cards and
 *    reloads aren't available, and card.create is refused.
 */
import { createTRPCClient, httpLink, TRPCClientError } from '@trpc/client';
import type { AppRouter } from '@zelto/api';
import { accounts, cards, passkeys, reloadOrders, riskHolds, screenList } from '@zelto/db';
import { TEST_DATABASE_URL } from '@zelto/db/testing';
import { geoFromBuffer, listScreener, parseBlocked } from '@zelto/risk';
import { countryMmdb } from '@zelto/risk/testing';
import { screenNewDeposits } from '@zelto/risk-ops';
import { spawn } from 'bun';
import { and, eq, isNull } from 'drizzle-orm';
import { chromium } from 'playwright';
import { type Address, createWalletClient, erc20Abi, http, parseUnits } from 'viem';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { ROOT } from './lib/e2e-env';
import { type BrowserUser, browserUser, rpcCall, startWebStack, until } from './lib/web-stack';

const PAUSED = 'Reloads are paused on this account. Contact Zelto support.';
const REGION = "Card ordering and reloads aren't available in your region.";
const BLOCKED_IP = '203.0.113.7'; // TEST-NET-3, mapped to IR by the fixture database

async function main() {
  if (process.argv.includes('--testnet')) throw new Error('m9a runs on the local clone only (bun run test:local:m9a)');
  const geo = geoFromBuffer(countryMmdb([{ cidr: '203.0.113.0/24', country: 'IR' }]));
  const stack = await startWebStack('m9a', {
    keeperSecret: crypto.getRandomValues(new Uint8Array(32)),
    trustProxy: true,
    risk: { country: geo.country, blocked: parseBlocked('CU,IR,KP,SY,RU,BY') },
  });
  const { env, d, db, origin, local, log } = stack;
  const wait = 60_000;
  const step = (n: number, what: string) => log(`${n}. ${what}`);
  const users: BrowserUser[] = [];
  const api = (token: string, headers: Record<string, string> = {}) =>
    createTRPCClient<AppRouter>({
      links: [httpLink({ url: `${origin}/trpc`, headers: { authorization: `Bearer ${token}`, ...headers } })],
    });
  const tokenOf = (u: BrowserUser) =>
    u.page.evaluate(
      () => (JSON.parse(sessionStorage.getItem('zelto-session') ?? '{}') as { token?: string }).token ?? '',
    );
  const refusal = (p: Promise<unknown>) =>
    p.then(
      () => 'ok',
      (e) => (e instanceof TRPCClientError ? `${e.data?.code}: ${e.message}` : String(e)),
    );
  const accountOf = async (u: BrowserUser) => {
    const { credentials } = await u.cdp.send('WebAuthn.getCredentials', { authenticatorId: u.first });
    const c = credentials[0];
    if (!c) throw new Error('no passkey on the authenticator');
    const id = Buffer.from(c.credentialId, 'base64').toString('base64url');
    const [pk] = await db.db.select().from(passkeys).where(eq(passkeys.credentialId, id));
    const [a] = pk ? await db.db.select().from(accounts).where(eq(accounts.id, pk.accountId)) : [];
    if (!a) throw new Error('no account row');
    return a;
  };
  const openHold = async (accountId: string) =>
    (
      await db.db
        .select()
        .from(riskHolds)
        .where(and(eq(riskHolds.accountId, accountId), isNull(riskHolds.clearedAt)))
    ).length > 0;

  try {
    if (!local) throw new Error('local mode expected');
    const browser = await chromium.launch();
    stack.stops.push(() => browser.close());
    const A = await browserUser(browser, origin, 'm9a:A', local);
    users.push(A);

    step(1, 'A creates an account and issues a card');
    await A.page.goto(`${origin}/dashboard`);
    await A.page.getByRole('button', { name: 'Create your account' }).click();
    await A.signedIn();
    const a = await accountOf(A);
    await A.tab('Card');
    await A.page.getByRole('button', { name: /Issue my card/ }).click();
    await until(
      'card issued',
      async () => (await db.db.select().from(cards).where(eq(cards.accountId, a.id)))[0]?.status === 'issued',
      wait,
    );

    step(2, 'a listed address sends A 5 tUSDC; screening holds A; the dashboard says so');
    const L = privateKeyToAccount(generatePrivateKey());
    await rpcCall(env.rpc, 'anvil_setBalance', [L.address, '0x2386F26FC10000']); // 0.01 ETH for gas
    await env.mint(L.address, parseUnits('5', 6));
    const wallet = createWalletClient({ chain: env.publicClient.chain, transport: http(env.rpc), account: L });
    const hash = await wallet.writeContract({
      address: d.usdc,
      abi: erc20Abi,
      functionName: 'transfer',
      args: [a.address as Address, parseUnits('5', 6)],
    });
    await env.publicClient.waitForTransactionReceipt({ hash });
    await db.db
      .insert(screenList)
      .values({ address: L.address.toLowerCase(), source: 'exploits', label: 'm9a e2e listed sender' });
    const screener = listScreener(db.db);
    await until(
      'deposit hold',
      async () => {
        await screenNewDeposits({ db: db.db, screener });
        return openHold(a.id);
      },
      wait,
    );
    await A.page.reload();
    await A.signedIn();
    await A.tab('Dashboard');
    await A.page.getByText(PAUSED).first().waitFor({ timeout: wait });
    log(`   A ${a.address} on hold after 5 tUSDC from ${L.address}`);

    step(3, '`bun run risk -- clear` lifts the hold');
    const cli = spawn(['bun', 'run', 'risk', '--', 'clear', a.address, '--note', 'm9a e2e: reviewed'], {
      cwd: ROOT,
      env: { ...process.env, DATABASE_URL: TEST_DATABASE_URL },
      stdout: 'pipe',
      stderr: 'pipe',
    });
    const out = await new Response(cli.stdout).text();
    if ((await cli.exited) !== 0 || !out.includes(`cleared: ${a.address}`))
      throw new Error(`risk clear failed: ${out} ${await new Response(cli.stderr).text()}`);
    if (await openHold(a.id)) throw new Error('hold still open after risk clear');
    await A.page.reload();
    await A.signedIn();
    await A.tab('Dashboard');
    if (await A.page.getByText(PAUSED).count()) throw new Error('paused message still shown after clear');

    step(4, 'A (a new account) sees its cap and is refused a $300 reload');
    await A.page.getByRole('button', { name: 'Reload card' }).first().click();
    await A.dialog.getByText(/You can reload \$250\.00 more today/).first().waitFor({ timeout: wait });
    await A.dialog.getByLabel(/Amount/).fill('300');
    await A.dialog.getByRole('button', { name: 'Review details' }).click();
    await A.dialog.locator('.form-error', { hasText: 'You can reload $250.00 more today' }).waitFor({ timeout: wait });
    const apiA = await refusal(api(await tokenOf(A)).reload.build.mutate({ amount: '300' }));
    if (apiA !== 'BAD_REQUEST: You can reload $250.00 more today.') throw new Error(`reload.build: ${apiA}`);
    if ((await db.db.select().from(reloadOrders).where(eq(reloadOrders.accountId, a.id))).length)
      throw new Error('an order was opened');
    await A.closeDialog();

    step(5, "B, from a blocked-country IP, is told cards aren't available and refused a card");
    const B = await browserUser(browser, origin, 'm9a:B', local, { 'x-real-ip': BLOCKED_IP });
    users.push(B);
    await B.page.goto(`${origin}/dashboard`);
    await B.page.getByRole('button', { name: 'Create your account' }).click();
    await B.signedIn();
    await B.page.getByText(REGION).first().waitFor({ timeout: wait });
    const b = await accountOf(B);
    const apiB = await refusal(api(await tokenOf(B), { 'x-real-ip': BLOCKED_IP }).card.create.mutate());
    if (apiB !== `FORBIDDEN: ${REGION}`) throw new Error(`card.create: ${apiB}`);
    const [bRow] = await db.db.select().from(accounts).where(eq(accounts.id, b.id));
    if (bRow?.lastCountry !== 'IR') throw new Error(`B last country ${bRow?.lastCountry}`);
    if ((await db.db.select().from(cards).where(eq(cards.accountId, b.id))).length) throw new Error('B got a card');

    log(`M9a ${env.mode} OK: hold from a listed sender, cleared by the CLI, $250 new-account cap, region refusal`);
  } catch (e) {
    for (const u of users) console.error(`[m9a] on screen: ${await u.onScreen()}`);
    throw e;
  } finally {
    await stack.stop();
  }
}

main().catch((e) => {
  console.error('[m9a] FAILED', e);
  process.exit(1);
});
```

Root `package.json`:
- Add to `scripts`: `"test:local:m9a": "bun run scripts/m9a-e2e.ts --local"`.
- Add to `dependencies`: `"@zelto/risk": "workspace:*"` and `"@zelto/risk-ops": "workspace:*"`.
- Run `bun install`.

- [ ] **Step 2: Run it and see it fail**

Run: `bun run test:local:m9a`
Expected: FAIL at type level or start. `startWebStack` has no `trustProxy`/`risk` options, so the API ignores the IP.
At step 5 B is not told anything, so it times out waiting for the region text. (Run `bun run typecheck` to see the
option error directly.)

- [ ] **Step 3: Implement**

`scripts/lib/web-stack.ts`:
- Add `import type { RiskServices } from '@zelto/api';` (next to the `createApp` import:
  `import { createApp, type RiskServices } from '@zelto/api';`).
- Change the signature to:

```ts
export async function startWebStack(
  name: string,
  opts: { keeperSecret: Uint8Array; manual?: boolean; trustProxy?: boolean; risk?: RiskServices },
) {
```

- In the `createApp(…)` options, add `trustProxy: opts.trustProxy,` next to `izipayWebhookSecret`, and
  `risk: opts.risk,` after `keeperSecret: opts.keeperSecret,` inside `services`.
- Change `browserUser`:

```ts
/** A browser user: its own context (session storage) and virtual authenticators; `headers` go on every request. */
export async function browserUser(
  browser: Browser,
  origin: string,
  label: string,
  local: boolean,
  headers?: Record<string, string>,
) {
  const context = await browser.newContext({ acceptDownloads: true, baseURL: origin, extraHTTPHeaders: headers });
```

`apps/web/scripts/serve.ts` line 13:

```ts
  // x-real-ip: what nginx sets in production; forwarded here so local runs can test the region check (the API reads
  // it only with TRUST_PROXY / trustProxy). This preview server is local-only (127.0.0.1).
  for (const h of ['authorization', 'content-type', 'accept', 'x-real-ip']) {
```

`.github/workflows/ci.yml`, e2e-local job, after the M8b step:

```yaml
      - name: M9a risk controls (hold from a listed sender, cleared by the CLI, new-account cap, blocked region; Chromium; local clone of 46630)
        run: bun run test:local:m9a
```

- [ ] **Step 4: Run it again**

Run: `bun run test:local:m9a`
Expected: it ends with `M9a local OK: hold from a listed sender, cleared by the CLI, $250 new-account cap, region refusal`.

Then re-run the earlier browser tests, which share `web-stack.ts`: `bun run test:local:m8a && bun run test:local:m8b`
Expected: both OK.

- [ ] **Step 5: Check**

Run: `bun run lint && bun run typecheck && bun run web:check`
Expected: clean.

### Task 14: Deploy, nginx and docs (deploy only after "Push it")

**Files:**
- Modify:
  - `deploy/Dockerfile` (after the dashboard build, line 18)
  - `deploy/compose.yml` (`x-zelto.environment`, lines 14-17; `app.environment`, lines 46-51)
  - `deploy/nginx/zelto-bank.com.conf` (after line 44)
  - `.gitignore`
- Modify:
  - `README.md` (Layout table; Running block)
  - `docs/spec/backend.md` (§8: add an "As built in M9a" paragraph; §10 M9 row)

**Interfaces:**
- Consumes: `bun run risk:geo-update` (Task 10), `TRUST_PROXY` / `RISK_GEO_DB` / `RISK_BLOCKED_COUNTRIES` (Tasks 4, 6, 7).
- Produces: the hosted stack reading real client IPs; docs.

- [ ] **Step 1: Write the failing check**

The check is a local image build with the region check wired. It needs Docker Desktop and network access to DB-IP.

Run: `docker build -f deploy/Dockerfile -t zelto:m9a-check . && docker run --rm -e TRUST_PROXY=1 zelto:m9a-check bun -e "const p=process.env.RISK_GEO_DB; if(!p||!(await Bun.file(p).exists())) { console.error('no geo db'); process.exit(1) } console.log('geo db', p)"`
Expected: FAIL with `no geo db`. The image has neither `RISK_GEO_DB` nor the file.

- [ ] **Step 2: Implement**

`deploy/Dockerfile`, after the `RUN ZELTO_RPC_URL=… build-dashboard.ts` line:

```dockerfile
# IP to country for the region check (M9a): DB-IP's free Country Lite (CC BY 4.0, credited in the dashboard footer),
# this month's edition (last month's until it is published). Every deploy rebuilds it; the API logs its month.
ENV RISK_GEO_DB=/app/data/dbip-country-lite.mmdb
RUN bun run risk:geo-update
```

`deploy/compose.yml`, in `x-zelto.environment` (`&env`), after `IZIPAY_SANDBOX: "1"`:

```yaml
    # Blocked countries for card ordering and reloads (API and keeper), until izipay sends its list.
    RISK_BLOCKED_COUNTRIES: CU,IR,KP,SY,RU,BY
```

In `app.environment`, after `WEB_ROOT: /app/apps/web/site`:

```yaml
      # The API reads the client IP from nginx's X-Real-IP; safe because the port is bound to 127.0.0.1 only.
      TRUST_PROXY: "1"
```

`deploy/nginx/zelto-bank.com.conf`, after `proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;`:

```nginx
    proxy_set_header X-Real-IP $remote_addr;
```

`.gitignore`, at the end:

```
# Local data: the DB-IP MMDB from bun run risk:geo-update
/data/
```

`README.md`:
- Layout table: add rows after `services/worker`:

```
| `packages/risk` | Risk controls (M9a): screening lists (OFAC SDN.XML, `exploits.json`) behind a `Screener` interface, new-account and escrow day caps (`capLeft`), DB-IP Country Lite MMDB reader, reload holds and the `risk_events` trail |
| `services/risk` | Deposit screening (every 30 s; lists daily, then every sender rescreened), filler and keeper risk hooks, operator CLI (`bun run risk -- holds \| hold \| clear \| check`), `bun run risk:geo-update`, `lists/exploits.json` |
```

- Change the `services/worker` row to mention "risk screening".
- Running block: add after the `test:local:m8b` line:

```
bun run test:local:m9a # M9a on the local clone: a listed sender holds the account, risk -- clear lifts it, $250 new-account cap, blocked-region card refusal
bun run check:admin-paths  # every state-changing contract function reviewed in contracts/admin-paths.json (after forge build)
bun run risk -- holds      # operator: open reload holds; also hold|clear <address> --note "…", check <address>
bun run risk:geo-update    # download DB-IP Country Lite to data/ (the image does this at build time)
CHAOS_SEED=<n> bun test services/filler/src/chaos.test.ts   # re-run one filler chaos seed (100 runs in CI)
```

`docs/spec/backend.md`:
- §8, after the bullet list, add:

```
As built in M9a: free lists only (OFAC SDN.XML daily, `services/risk/lists/exploits.json` with public sources) behind a `Screener` interface. A listed source of USDC received (indexed USDC `Transfer`, including Zelto-to-Zelto payments) or a listed order account puts a reload hold on the account; holds are cleared by an operator (`bun run risk -- clear`). Caps: $250 per UTC day for the first 7 days, always under the escrow's per-account day cap (`capLeft`). Region: DB-IP Country Lite by the request's `X-Real-IP`; blocked `CU IR KP SY RU BY` until izipay's list arrives; an IP the database cannot place is allowed. Every decision is a `risk_events` row.
```

- §10: replace the M9 row with two rows:

```
| M9a | Risk controls (screening, holds, new-account cap, geofence), filler chaos test, admin-path scan + attacker test | Chaos test (100 seeded runs) and both admin-path checks in CI; `bun run test:local:m9a` in CI; deployed, `bun run smoke:live` passes |
| M9b | Status page, provider B stub | Status page live; provider B switch tested |
```

- [ ] **Step 3: Run the check again**

Run: `docker build -f deploy/Dockerfile -t zelto:m9a-check . && docker run --rm -e TRUST_PROXY=1 zelto:m9a-check bun -e "const p=process.env.RISK_GEO_DB; if(!p||!(await Bun.file(p).exists())) { console.error('no geo db'); process.exit(1) } console.log('geo db', p)" && docker image rm zelto:m9a-check`
Expected: the build log shows `[risk] IP geolocation by DB-IP: Country Lite YYYY-MM (… bytes) -> /app/data/dbip-country-lite.mmdb`, then `geo db /app/data/dbip-country-lite.mmdb`.

- [ ] **Step 4: Full local verification**

Run: `bun run lint && bun run typecheck && bun run test && bun run test:services && bun run web:check && (cd contracts && forge build && forge test) && bun run check:abis && bun run check:admin-paths && bun run contracts:coverage && bun run test:local:m8a && bun run test:local:m8b && bun run test:local:m9a`
Expected: all green. Report the chaos seed and tally printed by `test:services`.

- [ ] **Step 5: Stop and wait for "Push it"**

Report to the user:
- the task list done;
- the decisions above (especially 1, 2, 4, 7, 13, 14);
- the chaos tally;
- the admin-path counts;
- that the admin-path record shows the burn-share exposure through `setAdapter` before the real adapter is set.

Do not commit, push or deploy until the user says "Push it".

- [ ] **Step 6: After "Push it": deploy and smoke**

Run: `bun run deploy:vps -- --setup`
Expected: it re-installs the nginx site (now with `X-Real-IP`), keeps the server `.env`, builds the image (the build
log shows the DB-IP month), restarts and waits for health.

Then on the server, through the same SSH access `deploy:vps` uses (no hostnames or IPs in any file or log pasted
into the repo):
- `docker compose -p zelto -f /opt/zelto/src/deploy/compose.yml logs app | grep "IP geolocation"` shows the month.
- `docker compose -p zelto -f /opt/zelto/src/deploy/compose.yml exec app bun run risk -- holds` prints
  `no open holds`.
- `docker compose -p zelto -f /opt/zelto/src/deploy/compose.yml logs worker | grep "\[risk\]"` shows `OFAC: N addresses`.

Run: `bun run smoke:live` from a machine in a country that is not blocked.
Expected: OK (it issues a card and pays; it reloads nothing).

Then update the README/HANDOFF notes as the user directs.

## Self-review

**Spec coverage**

| Design section | Task |
| --- | --- |
| Decisions: free lists behind an interface; hold on deposit hit; blocked countries `CU IR KP SY RU BY`; escrow cap after 7 days | 2 (`Screener`, `parseBlocked`, `capLeft`), 4 (hold on hit) |
| What exists: filler hook unused; no deposits; no client IP; no `risk_events`; `created_at` unread; no `capLeft`; no function enumeration; no crash-mid-step test | 5, 3, 7, 1, 2, 8, 12, 11 |
| `packages/risk`: Screener / `listScreener` | 2 |
| `updateOfac` (one transaction, removals, failure keeps old list, zero parsed = failure) | 2 (`replaceList`, tests) |
| `services/risk/lists/exploits.json` | 4 |
| `velocity(account, now)` | 2 (`velocityLeft`) |
| `geo` (DB-IP MMDB, `maxmind`, `RISK_BLOCKED_COUNTRIES`, unknown allowed) | 2, 7 |
| Data: `screen_list`, `deposits`, `risk_events`, `risk_holds`, `accounts.last_country/last_seen_at`, kinds and actions | 1 |
| Deposits (indexer; earlier transfers projected) | 3, 4 (`syncDeposits`) |
| Screening job (daily lists + rescreen; every 30 s; hit = event + hold; payments are deposits) | 4 |
| Enforcement: `card.create` | 8 |
| `reload.quote` (`capLeft`, `held`, `blocked`) | 8 |
| `reload.build` (hold, cap, region) | 8 |
| `autoreload.build` (hold, region) | 8 |
| keeper (hold skip, `capLeft` cap, `last_country`) | 6 |
| filler hook (hold, cap backstop, screens the account address) | 5 |
| Dashboard copy, auto-reload paused, `capLeft` line, region line | 9 |
| Client IP: nginx `X-Real-IP`, `TRUST_PROXY`, last country once a minute, DB-IP credit, MMDB at build, month logged | 14, 7, 9, 10 |
| Operator commands, VPS usage, events | 10, 14 |
| Chaos test (faults, supplier restart, webhooks lost, crash points, invariants, seed + history) | 11 |
| Admin-path scan (`check:admin-paths`, CI, access/moves/reason, missing/stale fail, test tokens) | 12 |
| `AdminPaths.t.sol` (every role, orders/stakes/cashback in place, outcomes) | 12 |
| Done when: CI chaos + admin checks | 11 (services job), 12 (contracts job) |
| Done when: unit / API / filler / keeper tests | 2, 4, 5, 6, 7, 8 |
| Done when: `test:local:m9a` four scenarios | 13 |
| Done when: deployed, `smoke:live` | 14 |
| Out of scope (status page, provider B, paid provider, tier caps, sub-country, outgoing sends) | not planned |

**Placeholder scan:**
- Every code step carries the code. There is no TBD/TODO, no "handle errors appropriately", and no "similar to Task N".
- Two values depend on the build, and the plan says to use what the tool prints:
  - the admin-path count in Task 12 Step 4;
  - the migration file's exact SQL in Task 1 Step 3, whose contents are specified.

**Type consistency:**
- `capLeft(deps: { db; escrow: EscrowReads }, account: CapAccount, at)`:
  - defined in Task 2;
  - used by `keeperRisk` (Task 6), `reloadCapLeft` (Task 7) and the tests.
- `CapAccount = { id; address; createdAt }`: the `accounts` rows passed in Tasks 6-8 are supersets.
- `KeeperRisk` (Task 6, keeper) matches what `keeperRisk` (Task 6, risk-ops) returns.
- `fillerRiskCheck` returns `(order: { id; accountId; amount; createdAt }) => Promise<RiskResult>`. That is assignable
  to `RiskCheck = (order: Order) => Promise<{ ok: true } | { ok: false; reason: string }>`, because `Order` has those
  fields.
- `RiskServices` is defined in `services/api/src/risk.ts` (Task 7) and consumed by `ApiServices.risk` (Task 7),
  `web-stack.ts` (Task 13) and `main.ts` (Task 7). `geo.country` has exactly its `country` signature.
- `DbOrTx` (Task 1) is accepted by every helper called inside transactions: `logEvent`, `setHold`, `clearHold`,
  `isHeld`, `velocityLeft`.
- Event kinds used:
  - `deposit_hit`, `order_hit`, `velocity`, `geo`, `hold_set`, `hold_cleared`, `list_update`, `check`.
  - All are in `RISK_KINDS`.
- Actions used:
  - `hold`, `refused`, `skipped`, `allowed`, `cleared`.
  - All are in `RISK_ACTIONS`.
- Messages:
  - The API uses `PAUSED_MESSAGE`, `REGION_MESSAGE` and `capMessage` (with a period).
  - The dashboard uses `PAUSED_COPY`, `REGION_COPY`, and `capLine` (no period; the dialog adds one).
  - Both contain the verbatim spec strings, and the e2e matches them as substrings.
