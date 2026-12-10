import { drizzle, type NodePgDatabase } from "drizzle-orm/node-postgres";
import type { Pool } from "pg";
import * as schema from "./schema.js";

export type Database = NodePgDatabase<typeof schema>;

/** Wraps a `pg` pool. The pool is shared with the job queue, so its lifecycle belongs to the caller. */
export function createDatabase(pool: Pool): Database {
  return drizzle(pool, { schema });
}
