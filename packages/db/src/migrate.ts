import path from "node:path";
import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import type { Pool } from "pg";

/** The SQL migrations shipped with this package (next to `src/` and `dist/`). */
export const migrationsFolder = path.resolve(import.meta.dirname, "../migrations");

/** Key of the session-level advisory lock that serialises concurrent migration runs. */
const MIGRATION_LOCK = "hashtext('nightmill:migrations')";

/**
 * Brings the database schema up to date. Safe to call on every start and from
 * several instances at once: applied migrations are skipped, and an advisory
 * lock makes concurrent callers wait for each other. Drizzle applies all
 * pending migrations in one transaction, so a failure leaves nothing half done.
 */
export async function runMigrations(pool: Pool): Promise<void> {
  const client = await pool.connect();
  try {
    await client.query(`select pg_advisory_lock(${MIGRATION_LOCK})`);
    try {
      await migrate(drizzle(client), { migrationsFolder });
    } finally {
      await client.query(`select pg_advisory_unlock(${MIGRATION_LOCK})`);
    }
  } finally {
    client.release();
  }
}
