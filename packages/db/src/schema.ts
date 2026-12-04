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
  orderId: bigint('order_id', { mode: 'bigint' })
    .primaryKey()
    .references(() => reloadOrders.id),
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

/** Projection tables, in the order they are cleared before a rebuild (children first). */
export const PROJECTION_TABLES = sql`fees, reload_orders, cashback_claims, cashback_epochs, stakes`;
