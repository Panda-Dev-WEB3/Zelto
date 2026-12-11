/**
 * Test database helper: a separate `zelto_test` database on the same server (created on first use, migrated),
 * so resetting tables never touches development data. TEST_DATABASE_URL overrides the URL.
 */
import { sql } from 'drizzle-orm';
import postgres from 'postgres';
import { connect, LOCAL_DATABASE_URL } from './index';
import { runMigrations } from './migrate';

export const TEST_DATABASE_URL =
  process.env.TEST_DATABASE_URL ?? LOCAL_DATABASE_URL.replace(/\/zelto$/, '/zelto_test');

let prepared: Promise<void> | undefined;

async function prepare() {
  const url = new URL(TEST_DATABASE_URL);
  const name = url.pathname.slice(1);
  const admin = postgres({ ...pgOpts(url), database: 'postgres', max: 1, onnotice: () => {} });
  try {
    const exists = await admin`select 1 from pg_database where datname = ${name}`;
    if (!exists.length) await admin.unsafe(`create database "${name.replace(/"/g, '')}"`);
  } finally {
    await admin.end();
  }
  await runMigrations(TEST_DATABASE_URL);
}

const pgOpts = (u: URL) => ({
  host: u.hostname,
  port: Number(u.port || 5432),
  username: decodeURIComponent(u.username),
  password: decodeURIComponent(u.password),
});

/** Connects to the (migrated) test database. `reset()` empties every table. */
export async function testDb() {
  prepared ??= prepare();
  await prepared;
  const conn = connect(TEST_DATABASE_URL);
  const reset = () =>
    conn.db.execute(
      sql`truncate risk_holds, risk_events, deposits, screen_list, payments, pending_ops, passkey_challenges, passkeys, chain_logs, indexer_state, cashback_leaves, cashback_runs, card_txns, autoreload_runs, autoreload_policies, card_topups, provider_events, cards, fees, reload_orders, cashback_claims, cashback_epochs, stakes, auth_challenges, accounts`,
    );
  return { ...conn, reset };
}
