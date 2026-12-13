import { mkdtemp, rm, stat, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type { Logger } from "@nightmill/sdk";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { RunLogs } from "./run-logs.js";

describe("RunLogs", () => {
  let dir: string;
  let warnings: string[];
  const logger: Logger = {
    debug() {},
    info() {},
    warn: (message) => {
      warnings.push(message);
    },
    error() {},
  };

  beforeEach(async () => {
    dir = await mkdtemp(path.join(tmpdir(), "nightmill-logs-"));
    warnings = [];
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  async function read(logs: RunLogs, location: string) {
    const result: string[] = [];
    for await (const { stream, line } of (await logs.read(location)) ?? []) {
      result.push(`${stream}: ${line}`);
    }
    return result;
  }

  it("keeps a run's output, readable while it goes on, for the owner only", async () => {
    const logs = new RunLogs({ directory: path.join(dir, "logs"), logger });
    const log = await logs.open("run-1");
    await log.write("stdout", "one\u2028still one");
    expect(await read(logs, log.location)).toEqual(["stdout: one\u2028still one"]);
    await log.write("stderr", "two");
    await log.close();
    expect(await read(logs, log.location)).toEqual(["stdout: one\u2028still one", "stderr: two"]);
    expect((await stat(path.join(dir, "logs/run-1.ndjson"))).mode & 0o777).toBe(0o600);
  });

  it("starts over when a run is followed again", async () => {
    const logs = new RunLogs({ directory: dir, logger });
    const before = await logs.open("r");
    await before.write("stdout", "first");
    await before.close();
    const again = await logs.open("r");
    await again.write("stdout", "first");
    await again.write("stdout", "second");
    await again.close();
    expect(await read(logs, again.location)).toEqual(["stdout: first", "stdout: second"]);
  });

  it("leaves out the middle of a long log, never the end", async () => {
    const logs = new RunLogs({ directory: dir, logger, maxBytes: 2000, tailBytes: 500 });
    const log = await logs.open("r");
    for (let i = 1; i <= 100; i++) await log.write("stdout", `line ${i}`);
    await log.write("nightmill", "the end");
    await log.close();
    const lines = await read(logs, log.location);
    expect(lines[0]).toBe("stdout: line 1");
    expect(lines.at(-1)).toBe("nightmill: the end");
    const gap = lines.findIndex((line) => line.includes("left out"));
    const before = Number(lines[gap - 1]?.split(" ").at(-1));
    const after = Number(lines[gap + 1]?.split(" ").at(-1));
    expect(lines[gap]).toBe(`nightmill: ${after - before - 1} lines left out: log too long`);
    expect((await stat(path.join(dir, "r.ndjson"))).size).toBeLessThan(2200);
  });

  it("does not fail a run when the log cannot be written", async () => {
    await writeFile(path.join(dir, "file"), "");
    const logs = new RunLogs({ directory: path.join(dir, "file"), logger });
    const log = await logs.open("r");
    await log.write("stdout", "lost");
    await log.close();
    expect(warnings).toHaveLength(1);
  });

  it("skips a line that was cut off", async () => {
    await writeFile(
      path.join(dir, "r.ndjson"),
      '{"time":"t","stream":"stdout","line":"whole"}\n{"time":"t","str',
    );
    expect(await read(new RunLogs({ directory: dir, logger }), "file:r.ndjson")).toEqual([
      "stdout: whole",
    ]);
  });

  it("deletes old logs, and nothing else", async () => {
    const logs = new RunLogs({ directory: dir, logger, keepDays: 2 });
    const days = (n: number) => new Date(Date.now() - n * 24 * 3600 * 1000);
    for (const [name, age] of [
      ["old.ndjson", 3],
      ["new.ndjson", 1],
      ["other.txt", 3],
    ] as const) {
      await writeFile(path.join(dir, name), "");
      await utimes(path.join(dir, name), days(age), days(age));
    }
    expect(await logs.prune()).toBe(1);
    expect(await logs.read("file:old.ndjson")).toBeUndefined();
    expect(await logs.read("file:new.ndjson")).toBeDefined();
    expect((await stat(path.join(dir, "other.txt"))).isFile()).toBe(true);
    expect(await new RunLogs({ directory: path.join(dir, "none"), logger }).prune()).toBe(0);
  });

  it("reads only logs", async () => {
    const logs = new RunLogs({ directory: dir, logger });
    await expect(logs.read("file:../secret.ndjson")).rejects.toThrow(/unsupported/);
    await expect(logs.open("../x")).rejects.toThrow(/bad run id/);
  });

  it("reads on from a position, in parts of complete lines", async () => {
    const logs = new RunLogs({ directory: dir, logger });
    const log = await logs.open("parts");
    const long = "ü".repeat(500);
    for (const line of ["a", long, "b"]) await log.write("stdout", line);
    await log.close();
    const read: string[] = [];
    let position = 0;
    let parts = 0;
    for (let more = true; more; parts++) {
      const part = await logs.readFrom(log.location, position, 100);
      if (part === undefined) throw new Error("no log");
      expect(part.start).toBe(position);
      read.push(...part.lines.map(({ line }) => line));
      position = part.next;
      more = part.more;
    }
    expect(read).toEqual(["a", long, "b"]);
    expect(parts).toBeGreaterThan(1);
    expect(await logs.readFrom(log.location, position)).toMatchObject({ lines: [], more: false });
    // The log was started again and is shorter now.
    expect(await logs.readFrom(log.location, position + 50)).toMatchObject({ start: 0 });
    expect(await logs.readFrom("file:gone.ndjson", 0)).toBeUndefined();
  });
});
