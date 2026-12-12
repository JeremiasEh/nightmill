import { readFile } from "node:fs/promises";
import { GitMirror } from "@nightmill/git";
import { type Logger, Secret } from "@nightmill/sdk";
import pg from "pg";
import { RunLogs } from "../factory/run-logs.js";
import type { InstanceConfig } from "./config.js";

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

export async function openPool(config: InstanceConfig, logger: Logger): Promise<pg.Pool> {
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
  return pool;
}

export function openMirror(config: InstanceConfig): GitMirror {
  return new GitMirror({ root: config.gitDirectory });
}

export function openRunLogs(config: InstanceConfig, logger: Logger): RunLogs {
  const { directory, maxMegabytesPerRun, keepDays } = config.logs;
  return new RunLogs({ directory, keepDays, maxBytes: maxMegabytesPerRun * 1024 * 1024, logger });
}
