import {
  type AuditCheck,
  type ChainedAuditEvent,
  exportAudit,
  verifyAudit,
} from "@nightmill/server";
import type { Pool } from "pg";
import { UsageError } from "./commands.js";

export interface AuditEnvironment {
  pool: Pool;
  write: (text: string) => void;
  sleep: (ms: number) => Promise<void>;
  /** For tests: how the database is read. */
  verify?: (pool: Pool) => Promise<AuditCheck>;
  read?: (
    pool: Pool,
    page: { after: number; limit: number },
  ) => Promise<{ entries: ChainedAuditEvent[]; next: number }>;
}

/** Runs `nightmill audit …`; false if the audit log is broken. */
export async function runAuditCommand(args: string[], env: AuditEnvironment): Promise<boolean> {
  const [command, ...rest] = args;
  const { pool, write } = env;
  if (command === "verify") {
    if (rest.length > 0) throw new UsageError("too many arguments for audit verify");
    const check = await (env.verify ?? verifyAudit)(pool);
    write(
      check.ok
        ? `The audit log is whole: ${check.entries} ${check.entries === 1 ? "entry" : "entries"}.\n`
        : `The audit log is broken at entry ${check.broken?.seq}: ${check.broken?.reason}.\n`,
    );
    if (check.head) {
      write(
        `${check.ok ? "Last" : "Last whole"} entry ${check.head.seq} (${check.head.at}): ${check.head.hash}\n`,
      );
    }
    return check.ok;
  }
  if (command === "export") {
    let after = 0;
    let follow = false;
    for (let index = 0; index < rest.length; index++) {
      const arg = rest[index];
      if (arg === "-f" || arg === "--follow") follow = true;
      else if (arg === "--after") {
        after = Number(rest[++index]);
        if (!Number.isInteger(after) || after < 0)
          throw new UsageError("--after takes an entry's number");
      } else throw new UsageError(`audit export does not take ${arg}`);
    }
    const read = env.read ?? exportAudit;
    for (;;) {
      const page = await read(pool, { after, limit: 1000 });
      for (const entry of page.entries) write(`${JSON.stringify(entry)}\n`);
      after = page.next;
      if (page.entries.length === 1000) continue;
      if (!follow) return true;
      await env.sleep(10_000);
    }
  }
  throw new UsageError("use: nightmill audit verify|export [--after <n>] [-f]");
}
