import { readFile } from "node:fs/promises";
import { hostname } from "node:os";
import { GitMirror } from "@nightmill/git";
import { type GitRemote, type Logger, type RepoRef, Secret } from "@nightmill/sdk";
import pg from "pg";
import { RunLogs, type SharedLogStorage } from "../factory/run-logs.js";
import type { InstanceConfig } from "./config.js";
import { SharedMirror } from "./shared-mirror.js";

/** JSON lines, like the other nightmill services. */
export function jsonLogger(): Logger {
  const write =
    (level: string) =>
    (message: string, fields: Record<string, unknown> = {}) => {
      process.stderr.write(
        `${JSON.stringify({ time: new Date().toISOString(), level, message, ...fields })}\n`,
      );
    };
  return { debug: () => {}, info: write("info"), warn: write("warn"), error: write("error") };
}

export async function readSecret(file: string): Promise<Secret> {
  return new Secret((await readFile(file, "utf8")).trim());
}

/** The database; `waitSeconds` long for one that is still starting. */
export async function openPool(
  config: InstanceConfig,
  logger: Logger,
  waitSeconds = 0,
): Promise<pg.Pool> {
  const { host, port, name, user, passwordFile } = config.database;
  const password = await readSecret(passwordFile);
  const pool = new pg.Pool({
    host,
    port,
    user,
    database: name,
    password: password.reveal(),
    max: config.runner.maxConcurrentRuns + 12,
  });
  // A connection that breaks is replaced; without listeners it would end the process.
  const lost = (error: Error) => logger.warn("database connection lost", { reason: error.message });
  pool.on("error", lost);
  pool.on("connect", (client) => client.on("error", lost));
  if (waitSeconds > 0) await reachable(pool, logger, waitSeconds);
  return pool;
}

/**
 * The git mirrors. With `pool`, a mirror's sync waits for the same mirror's
 * syncs on other servers, which share the directory.
 */
export function openMirror(
  config: InstanceConfig,
  pool?: pg.Pool,
  /** Storage that servers share: then each has git copies of its own. */
  shared?: {
    storage: SharedLogStorage;
    remote: (repo: RepoRef) => Promise<GitRemote>;
    logger: Logger;
  },
): GitMirror {
  // Copies of its own: other servers' syncs of the same repository need not wait.
  const scope = shared ? `${hostname()}:` : "";
  const options = {
    root: config.gitDirectory,
    ...(pool && {
      lock: <T>(dir: string, work: () => Promise<T>) =>
        withAdvisoryLock(pool, `mirror:${scope}${dir}`, work),
    }),
  };
  return shared ? new SharedMirror(options, shared) : new GitMirror(options);
}

/** Runs `work` while holding a Postgres advisory lock: one process at a time, across servers. */
export async function withAdvisoryLock<T>(
  pool: pg.Pool,
  name: string,
  work: () => Promise<T>,
): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query("select pg_advisory_lock(hashtext($1))", [name]);
    try {
      return await work();
    } finally {
      await client.query("select pg_advisory_unlock(hashtext($1))", [name]);
    }
  } finally {
    client.release();
  }
}

export function openRunLogs(
  config: InstanceConfig,
  logger: Logger,
  shared?: SharedLogStorage,
): RunLogs {
  const { directory, maxMegabytesPerRun, keepDays } = config.logs;
  return new RunLogs({
    directory,
    keepDays,
    maxBytes: maxMegabytesPerRun * 1024 * 1024,
    logger,
    shared,
  });
}

/** Network errors of a database that is still starting, as beside it in a cluster. */
const STARTING = new Set(["ECONNREFUSED", "ENOTFOUND", "EAI_AGAIN", "ETIMEDOUT", "57P03"]);

async function reachable(pool: pg.Pool, logger: Logger, waitSeconds: number): Promise<void> {
  const deadline = Date.now() + waitSeconds * 1000;
  for (let waited = false; ; waited = true) {
    try {
      await pool.query("SELECT 1");
      return;
    } catch (error) {
      const code = (error as { code?: string }).code;
      if (code === undefined || !STARTING.has(code) || Date.now() >= deadline) throw error;
      if (!waited) logger.info("waiting for the database", { reason: code });
      await new Promise((resolve) => setTimeout(resolve, 2000));
    }
  }
}
