import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import path from "node:path";
import pg from "pg";

/**
 * Integration tests need a Postgres server: set DATABASE_URL (in the
 * environment or in the repository's `.env`) to a role that may create
 * databases. Without it the tests are skipped locally, but fail in CI
 * (CI=true), so a misconfigured pipeline cannot pass silently.
 */
const envFile = path.resolve(import.meta.dirname, "../../../../.env");
if (!process.env.DATABASE_URL && existsSync(envFile)) process.loadEnvFile(envFile);

export const databaseUrl = process.env.DATABASE_URL;

if (!databaseUrl && process.env.CI) {
  throw new Error(
    "DATABASE_URL must be set in CI: the database integration tests cannot be skipped",
  );
}

export interface TestDatabase {
  pool: pg.Pool;
  drop(): Promise<void>;
}

/** Creates an empty database with a unique name and returns a pool connected to it. */
export async function createTestDatabase(): Promise<TestDatabase> {
  if (!databaseUrl) throw new Error("DATABASE_URL is not set");
  const name = `nightmill_test_${randomBytes(6).toString("hex")}`;

  const admin = new pg.Client({ connectionString: databaseUrl });
  await admin.connect();
  try {
    await admin.query(`create database "${name}"`);
  } finally {
    await admin.end();
  }

  const url = new URL(databaseUrl);
  url.pathname = `/${name}`;
  const pool = new pg.Pool({ connectionString: url.toString(), max: 4 });

  return {
    pool,
    async drop() {
      await pool.end();
      const client = new pg.Client({ connectionString: databaseUrl });
      await client.connect();
      try {
        await client.query(`drop database if exists "${name}" with (force)`);
      } finally {
        await client.end();
      }
    },
  };
}
