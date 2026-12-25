import type { Pool } from "pg";
import { describe, expect, it } from "vitest";
import { runAuditCommand } from "./audit-command.js";

const pool = {} as Pool;
const at = "2026-12-25T01:00:00.000Z";

describe("nightmill audit", () => {
  it("says whether the chain is whole, and its last entry", async () => {
    const lines: string[] = [];
    const write = (text: string) => lines.push(text);
    const head = { seq: 2, hash: "ab".repeat(32), at };
    expect(
      await runAuditCommand(["verify"], {
        pool,
        write,
        sleep: async () => {},
        verify: async () => ({ ok: true, entries: 2, head }),
      }),
    ).toBe(true);
    expect(
      await runAuditCommand(["verify"], {
        pool,
        write,
        sleep: async () => {},
        verify: async () => ({
          ok: false,
          entries: 1,
          head: { ...head, seq: 1 },
          broken: { seq: 2, reason: "entry 2 is not as it was written" },
        }),
      }),
    ).toBe(false);
    expect(lines).toEqual([
      "The audit log is whole: 2 entries.\n",
      `Last entry 2 (${at}): ${head.hash}\n`,
      "The audit log is broken at entry 2: entry 2 is not as it was written.\n",
      `Last whole entry 1 (${at}): ${head.hash}\n`,
    ]);
  });

  it("prints the entries after one as JSON lines, and keeps going with -f", async () => {
    const lines: string[] = [];
    const asked: number[] = [];
    const entry = (seq: number) => ({
      seq,
      hash: "h",
      at,
      actor: "a",
      action: "user.added",
      subject: null,
      details: {},
    });
    let sleeps = 0;
    const env = {
      pool,
      write: (text: string) => lines.push(text),
      read: async (_: Pool, { after }: { after: number }) => {
        asked.push(after);
        return after < 3
          ? { entries: [entry(after + 1)], next: after + 1 }
          : { entries: [], next: after };
      },
    };
    await runAuditCommand(["export", "--after", "1"], { ...env, sleep: async () => {} });
    expect(lines.map((line) => JSON.parse(line).seq)).toEqual([2]);
    await expect(
      runAuditCommand(["export", "-f"], {
        ...env,
        sleep: async () => {
          if (++sleeps === 3) throw new Error("enough");
        },
      }),
    ).rejects.toThrow("enough");
    expect(asked).toEqual([1, 0, 1, 2]);
    await expect(
      runAuditCommand(["export", "--after", "x"], { ...env, sleep: async () => {} }),
    ).rejects.toThrow("--after takes an entry's number");
    await expect(runAuditCommand(["delete"], { ...env, sleep: async () => {} })).rejects.toThrow(
      "use: nightmill audit",
    );
  });
});
