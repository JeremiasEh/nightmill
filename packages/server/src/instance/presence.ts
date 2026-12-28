import { mkdir, readdir, rm, stat, writeFile } from "node:fs/promises";
import { hostname } from "node:os";
import path from "node:path";
import type { Pool } from "pg";

/** Where each server leaves its name, in the directory they all must share. */
const FOLDER = ".nightmill-servers";

const fileName = (instance: string) => instance.replace(/[^A-Za-z0-9_.-]/g, "_");

/** Thrown when this server does not share the directory of the others. */
export class NotSharedError extends Error {}

/**
 * Several servers may share one database, if they also share the git
 * mirrors, bundles and run logs: a run's result, kept in the mirror by one,
 * is published by another. Each leaves its name in the directory; a server
 * that finds none of the other live servers' names there does not start.
 */
export async function joinServers(
  pool: Pool,
  directory: string,
  { instance = hostname(), withinMs = 120_000 }: { instance?: string; withinMs?: number } = {},
): Promise<void> {
  const folder = path.join(directory, FOLDER);
  const { rows } = await pool.query<{ instance: string }>(
    `select distinct instance from server_workers
     where heartbeat_at > now() - $2 * interval '1 millisecond' and instance <> $1`,
    [instance, withinMs],
  );
  const others = rows.map((row) => row.instance);
  if (others.length > 0) {
    const seen = await Promise.all(
      others.map((other) =>
        stat(path.join(folder, fileName(other))).then(
          () => true,
          () => false,
        ),
      ),
    );
    if (!seen.some(Boolean)) {
      throw new NotSharedError(
        `other servers use this database (${others.join(", ")}), but not ${directory}: ` +
          "servers on one database must share the git, bundle and log directories",
      );
    }
  }
  await mkdir(folder, { recursive: true });
  await writeFile(path.join(folder, fileName(instance)), `${new Date().toISOString()}\n`);
  // Names of servers gone for a day go.
  const { rows: known } = await pool.query<{ instance: string }>(
    "select distinct instance from server_workers where heartbeat_at > now() - interval '1 day'",
  );
  const keep = new Set([fileName(instance), ...known.map((row) => fileName(row.instance))]);
  for (const name of await readdir(folder).catch(() => [] as string[])) {
    if (!keep.has(name)) await rm(path.join(folder, name), { force: true });
  }
}
