/**
 * Zelto Postgres schema (backend spec §5), M4 subset plus indexer bookkeeping.
 *
 * chain_logs is the source of truth: every decoded Zelto contract log, stored once (chain, tx, log index).
 * The other chain-derived tables are projections of it and can be rebuilt from it (the indexer does so on a reorg).
 * Amounts are numeric in token units (USDC 6 decimals, ZELT 18 decimals), never floats.
 */
import { sql } from 'drizzle-orm';
import {
  bigint,
  bigserial,
  boolean,
  char,
  customType,
  index,
  integer,
  jsonb,
  numeric,
  pgTable,
  primaryKey,
  smallint,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from 'drizzle-orm/pg-core';

const bytea = customType<{ data: Uint8Array; driverData: Uint8Array }>({ dataType: () => 'bytea' });
const usdc = (name: string) => numeric(name, { precision: 20, scale: 6 });
const zelt = (name: string) => numeric(name, { precision: 38, scale: 18 });

// ------------------------------------------------------------------ indexer

export const chainLogs = pgTable(
  'chain_logs',
  {
    chainId: integer('chain_id').notNull(),
    blockNumber: bigint('block_number', { mode: 'bigint' }).notNull(),
    blockHash: text('block_hash').notNull(),
    blockTime: timestamp('block_time', { withTimezone: true }).notNull(),
    txHash: text('tx_hash').notNull(),
    logIndex: integer('log_index').notNull(),
    address: text('address').notNull(),
    contract: text('contract').notNull(),
    event: text('event').notNull(),
    args: jsonb('args').notNull(),
    finalized: boolean('finalized').notNull().default(false),
    indexedAt: timestamp('indexed_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    primaryKey({ columns: [t.chainId, t.txHash, t.logIndex] }),
    index('chain_logs_block_idx').on(t.chainId, t.blockNumber),
    // Backfill of USDC transfers to accounts created after the transfer (risk deposits sync).
    index('chain_logs_usdc_to_idx')
      .on(sql`lower(${t.args}->>'to')`)
      .where(sql`${t.contract} = 'usdc' and ${t.event} = 'Transfer'`),
  ],
);

export const indexerState = pgTable('indexer_state', {
  chainId: integer('chain_id').primaryKey(),
  /** Next block to read new logs from. */
  nextBlock: bigint('next_block', { mode: 'bigint' }).notNull(),
  finalizedBlock: bigint('finalized_block', { mode: 'bigint' }).notNull().default(sql`0`),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
});

// ------------------------------------------------------------------ accounts and auth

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

export const authChallenges = pgTable('auth_challenges', {
  nonce: text('nonce').primaryKey(),
  address: text('address').notNull(),
  message: text('message').notNull(),
  expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
  usedAt: timestamp('used_at', { withTimezone: true }),
});

// ------------------------------------------------------------------ projections

export const reloadOrders = pgTable(
  'reload_orders',
  {
    id: bigint('id', { mode: 'bigint' }).primaryKey(), // escrow order id
    accountId: uuid('account_id')
      .notNull()
      .references(() => accounts.id),
    cardRef: text('card_ref').notNull(),
    amount: usdc('amount').notNull(),
    /** Supplier cost passed through to settlement on fill (izipay: ~3.1% + $1.77). */
    cost: usdc('cost').notNull().default('0'),
    fee: usdc('fee').notNull(),
    status: text('status', { enum: ['open', 'filled', 'refunded'] }).notNull(),
    providerRefHash: text('provider_ref_hash'),
    openedTx: text('opened_tx').notNull(),
    openedBlock: bigint('opened_block', { mode: 'bigint' }).notNull(),
    settledTx: text('settled_tx'),
    deadline: timestamp('deadline', { withTimezone: true }).notNull(),
    auto: boolean('auto').notNull().default(false),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull(),
  },
  (t) => [index('reload_orders_account_idx').on(t.accountId)],
);

export const fees = pgTable('fees', {
  orderId: bigint('order_id', { mode: 'bigint' }).primaryKey(), // projection, rebuilt together with reload_orders
  amount: usdc('amount').notNull(),
  fillTx: text('fill_tx').notNull(),
  at: timestamp('at', { withTimezone: true }).notNull(),
});

export const cashbackEpochs = pgTable('cashback_epochs', {
  epoch: bigint('epoch', { mode: 'bigint' }).primaryKey(),
  root: text('root').notNull(),
  total: usdc('total').notNull(),
  claimed: usdc('claimed').notNull().default('0'),
  status: text('status', { enum: ['posted', 'vetoed', 'expired'] }).notNull(),
  postedTx: text('posted_tx').notNull(),
  claimableAt: timestamp('claimable_at', { withTimezone: true }).notNull(),
});

export const cashbackClaims = pgTable(
  'cashback_claims',
  {
    epoch: bigint('epoch', { mode: 'bigint' }).notNull(),
    account: text('account').notNull(),
    amount: usdc('amount').notNull(),
    tx: text('tx').notNull(),
    at: timestamp('at', { withTimezone: true }).notNull(),
  },
  (t) => [primaryKey({ columns: [t.epoch, t.account] })],
);

export const stakes = pgTable('stakes', {
  account: text('account').primaryKey(),
  amount: zelt('amount').notNull(),
  lockedUntil: timestamp('locked_until', { withTimezone: true }).notNull(),
  updatedTx: text('updated_tx').notNull(),
});

// ------------------------------------------------------------------ cards (M5) - operational state, not projections

/** One virtual card per account at the supplier. `cardRef` = keccak256(providerCardId, account, salt) goes on chain. */
export const cards = pgTable('cards', {
  id: uuid('id').primaryKey().defaultRandom(),
  accountId: uuid('account_id')
    .notNull()
    .references(() => accounts.id),
  provider: text('provider').notNull(),
  providerCardId: text('provider_card_id').notNull().unique(),
  cardRef: text('card_ref').notNull().unique(),
  salt: text('salt').notNull(),
  status: text('status', { enum: ['pending_payment', 'issued', 'frozen', 'closed'] }).notNull(),
  last4: char('last4', { length: 4 }),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
});

export const TOPUP_STATUSES = [
  'claimed', // the filler owns this order (single writer)
  'skipped', // not attempted (unknown card, too late, limits, risk): refunds at the deadline
  'requesting', // top-up request about to be sent (persisted first: a crash here means "unknown")
  'invoiced', // izipay returned the invoice
  'paying', // invoice payment about to be sent (persisted first)
  'paid', // invoice paid; waiting for topup.completed
  'completed', // card credited; escrow fill pending
  'filled', // escrow fill confirmed on chain
  'failed', // supplier or payment definitely did not happen: refunds at the deadline
  'review', // outcome unknown or money moved on one side only: an operator must look
] as const;

/** The filler's record of one reload order (spec §4 filler: single writer per order). */
export const cardTopups = pgTable('card_topups', {
  // No foreign key to reload_orders: that projection is truncated and rebuilt on a reorg; this state must survive.
  orderId: bigint('order_id', { mode: 'bigint' }).primaryKey(),
  cardId: uuid('card_id').references(() => cards.id),
  status: text('status', { enum: TOPUP_STATUSES }).notNull(),
  creditCents: bigint('credit_cents', { mode: 'bigint' }),
  invoiceCents: bigint('invoice_cents', { mode: 'bigint' }),
  topupId: text('topup_id'),
  paymentId: text('payment_id'),
  invoice: jsonb('invoice'),
  paidAt: timestamp('paid_at', { withTimezone: true }),
  providerTxId: text('provider_tx_id'),
  fillTx: text('fill_tx'),
  note: text('note'),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
});

/** Verified supplier webhooks (identifiers only), deduplicated by event id. */
export const providerEvents = pgTable(
  'provider_events',
  {
    id: bigserial('id', { mode: 'bigint' }).primaryKey(),
    provider: text('provider').notNull(),
    eventId: text('event_id').notNull(),
    type: text('type').notNull(),
    providerCardId: text('provider_card_id'),
    paymentId: text('payment_id'),
    topupId: text('topup_id'),
    transactionId: text('transaction_id'),
    receivedAt: timestamp('received_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [uniqueIndex('provider_events_dedupe').on(t.provider, t.eventId)],
);

// ------------------------------------------------------------------ cashback (M7)

/** Card transactions from the supplier feed (spec §5). Amounts in USD as the supplier reports them. */
export const cardTxns = pgTable(
  'card_txns',
  {
    id: text('id').primaryKey(), // supplier transaction id
    cardId: uuid('card_id')
      .notNull()
      .references(() => cards.id),
    at: timestamp('at', { withTimezone: true }).notNull(),
    type: text('type').notNull(),
    isCredit: boolean('is_credit').notNull(),
    amount: numeric('amount', { precision: 20, scale: 6 }).notNull(),
    currency: char('currency', { length: 3 }).notNull(),
    mcc: char('mcc', { length: 4 }),
    merchant: text('merchant'),
    status: text('status').notNull(),
    syncedAt: timestamp('synced_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index('card_txns_card_at_idx').on(t.cardId, t.at)],
);

/** One cashback run per weekly epoch: what the engine computed and posted. */
export const cashbackRuns = pgTable('cashback_runs', {
  epoch: bigint('epoch', { mode: 'bigint' }).primaryKey(),
  weekStart: timestamp('week_start', { withTimezone: true }).notNull(),
  weekEnd: timestamp('week_end', { withTimezone: true }).notNull(),
  /** Distributor balance not owed to earlier epochs, when computed (USDC). */
  poolAvailable: usdc('pool_available').notNull(),
  /** Sum of leaves before and after pro-rata scaling (USDC). */
  totalRaw: usdc('total_raw').notNull(),
  total: usdc('total').notNull(),
  /** Scale applied, in parts per million (1_000_000 = paid in full). */
  scalePpm: integer('scale_ppm').notNull(),
  root: text('root').notNull(),
  leavesCsv: text('leaves_csv').notNull(),
  status: text('status', { enum: ['built', 'posted'] }).notNull(),
  postTx: text('post_tx'),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
});

/** Per-account cashback of an epoch, with its Merkle proof (spec §5 cashback_leaves). */
export const cashbackLeaves = pgTable(
  'cashback_leaves',
  {
    epoch: bigint('epoch', { mode: 'bigint' }).notNull(),
    accountId: uuid('account_id')
      .notNull()
      .references(() => accounts.id),
    address: text('address').notNull(),
    amount: usdc('amount').notNull(),
    spend: usdc('spend').notNull(),
    tier: smallint('tier').notNull(),
    rateBps: integer('rate_bps').notNull(),
    basis: text('basis', { enum: ['spend', 'spent_reload'] }).notNull(),
    proof: jsonb('proof').notNull(),
  },
  (t) => [primaryKey({ columns: [t.epoch, t.accountId] })],
);

// ------------------------------------------------------------------ auto-reload (M6)

/** One active auto-reload permission per account (backend spec §5). Amounts in USDC. */
export const autoreloadPolicies = pgTable('autoreload_policies', {
  accountId: uuid('account_id')
    .primaryKey()
    .references(() => accounts.id),
  cardId: uuid('card_id')
    .notNull()
    .references(() => cards.id),
  floor: usdc('floor').notNull(),
  target: usdc('target').notNull(),
  dailyCap: usdc('daily_cap').notNull(),
  maxPerReload: usdc('max_per_reload').notNull(),
  expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
  /** Kernel permission id (bytes4) and the nonce its session key was derived with. */
  permissionId: text('permission_id').notNull(),
  keyNonce: integer('key_nonce').notNull(),
  sessionKeyAddr: text('session_key_addr').notNull(),
  active: boolean('active').notNull().default(true),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
});

/** Every keeper decision (spec §4: "logs every decision"). */
export const autoreloadRuns = pgTable(
  'autoreload_runs',
  {
    id: bigserial('id', { mode: 'bigint' }).primaryKey(),
    accountId: uuid('account_id').notNull(),
    at: timestamp('at', { withTimezone: true }).notNull().defaultNow(),
    decision: text('decision').notNull(),
    balanceUsd: usdc('balance_usd'),
    amountUsd: usdc('amount_usd'),
    userOpHash: text('user_op_hash'),
    txHash: text('tx_hash'),
    note: text('note'),
  },
  (t) => [index('autoreload_runs_account_idx').on(t.accountId, t.at)],
);

/** Projection tables, in the order they are cleared before a rebuild (children first). */
export const PROJECTION_TABLES = sql`fees, reload_orders, cashback_claims, cashback_epochs, stakes, deposits`;

// ------------------------------------------------------------------ web app (M8a)

/** Passkeys registered through the web app: an index from credential id to account, never a key Zelto can use. */
export const passkeys = pgTable(
  'passkeys',
  {
    credentialId: text('credential_id').primaryKey(), // base64url
    accountId: uuid('account_id')
      .notNull()
      .references(() => accounts.id),
    pubX: text('pub_x').notNull(), // 0x-hex P-256 coordinates
    pubY: text('pub_y').notNull(),
    rpId: text('rp_id').notNull(),
    /** primary = the root WebAuthn validator; second = the validator copy (M8b), a non-root validator. */
    slot: text('slot', { enum: ['primary', 'second'] })
      .notNull()
      .default('primary'),
    /** A second passkey stays pending until the op installing it on chain lands. */
    pending: boolean('pending').notNull().default(false),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    lastUsedAt: timestamp('last_used_at', { withTimezone: true }),
  },
  (t) => [index('passkeys_account_idx').on(t.accountId)],
);

/** Single-use WebAuthn challenges: sign-in (no account yet) or a step-up for card details (bound to an account). */
export const passkeyChallenges = pgTable('passkey_challenges', {
  nonce: text('nonce').primaryKey(), // base64url, the WebAuthn challenge
  purpose: text('purpose', { enum: ['login', 'secrets'] }).notNull(),
  accountId: uuid('account_id').references(() => accounts.id),
  expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
  usedAt: timestamp('used_at', { withTimezone: true }),
});

/** UserOperations built by the API for the browser to check and sign (5 min), then submitted once. */
export const pendingOps = pgTable(
  'pending_ops',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    accountId: uuid('account_id')
      .notNull()
      .references(() => accounts.id),
    kind: text('kind', {
      enum: [
        'reload',
        'refund',
        'claim',
        'revoke',
        'faucet',
        'autoreload',
        'pay',
        'passkeyAdd',
        'passkeyRemove',
      ],
    }).notNull(),
    userOpHash: text('user_op_hash').notNull().unique(),
    /** The unsigned v0.7 UserOperation, bigints as decimal strings. */
    op: jsonb('op').notNull(),
    summary: jsonb('summary').notNull(),
    status: text('status', { enum: ['built', 'submitting', 'done', 'failed'] }).notNull(),
    txHash: text('tx_hash'),
    error: text('error'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
  },
  (t) => [index('pending_ops_account_idx').on(t.accountId)],
);

// ------------------------------------------------------------------ web app (M8b)

/** Zelto-to-Zelto payments (pay-a-user), written when the transfer op lands. Both sides read it for history. */
export const payments = pgTable(
  'payments',
  {
    id: bigserial('id', { mode: 'bigint' }).primaryKey(),
    fromAccountId: uuid('from_account_id')
      .notNull()
      .references(() => accounts.id),
    toAccountId: uuid('to_account_id').references(() => accounts.id),
    toAddress: text('to_address').notNull(),
    /** Zelto numbers at payment time (the sender's may be null if it registered in the same op). */
    fromNumber: integer('from_number'),
    toNumber: integer('to_number').notNull(),
    amount: usdc('amount').notNull(),
    txHash: text('tx_hash').notNull().unique(),
    at: timestamp('at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index('payments_from_idx').on(t.fromAccountId, t.at),
    index('payments_to_idx').on(t.toAccountId, t.at),
  ],
);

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
  (t) => [
    index('risk_events_account_idx').on(t.accountId, t.at),
    // One deposit_hit per deposit (tx, logIndex), even with concurrent screening passes.
    uniqueIndex('risk_events_deposit_hit_uq')
      .on(sql`(${t.detail}->>'tx')`, sql`(${t.detail}->>'logIndex')`)
      .where(sql`${t.kind} = 'deposit_hit'`),
  ],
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
