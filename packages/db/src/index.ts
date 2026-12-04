import { drizzle, type PostgresJsDatabase } from 'drizzle-orm/postgres-js';
import postgres from 'postgres';
import * as schema from './schema';

export * from './schema';
export { schema };

export type Db = PostgresJsDatabase<typeof schema>;

export const LOCAL_DATABASE_URL = 'postgres://zelto:zelto@127.0.0.1:54329/zelto';

/** Opens a connection pool. `close()` ends it (tests, scripts). */
export function connect(url = process.env.DATABASE_URL ?? LOCAL_DATABASE_URL) {
  const sql = postgres(url, { max: 10, onnotice: () => {} });
  const db: Db = drizzle(sql, { schema });
  return { db, sql, close: () => sql.end({ timeout: 5 }) };
}
