/** Applies the committed migrations in packages/db/drizzle. `DATABASE_URL` selects the database. */
import { join } from 'node:path';
import { migrate } from 'drizzle-orm/postgres-js/migrator';
import { connect } from './index';

export async function runMigrations(url?: string) {
  const conn = connect(url);
  try {
    await migrate(conn.db, { migrationsFolder: join(import.meta.dir, '..', 'drizzle') });
  } finally {
    await conn.close();
  }
}

if (import.meta.main) {
  await runMigrations();
  console.log('[db] migrations applied');
}
