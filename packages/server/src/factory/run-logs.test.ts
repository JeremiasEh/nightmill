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

describe("RunLogs in storage that servers share", () => {
  let one: string;
  let two: string;
  const quiet: Logger = { debug() {}, info() {}, warn() {}, error() {} };
  const storage = () => {
    const objects = new Map<string, Buffer>();
    return {
      objects,
      list: async () => [...objects.keys()],
      put: async (name: string, source: { open(): Iterable<Buffer> }) => {
        objects.set(name, Buffer.concat([...source.open()]));
      },
      get: async (name: string) => objects.get(name),
      delete: async (name: string) => {
        objects.delete(name);
      },
    };
  };
  beforeEach(async () => {
    one = await mkdtemp(path.join(tmpdir(), "nightmill-logs-one-"));
    two = await mkdtemp(path.join(tmpdir(), "nightmill-logs-two-"));
  });
  afterEach(async () => {
    await rm(one, { recursive: true, force: true });
    await rm(two, { recursive: true, force: true });
  });

  it("shows another server's log a few seconds late, and whole once the run ended", async () => {
    const shared = storage();
    const writer = new RunLogs({ directory: one, logger: quiet, shared, flushMs: 10 });
    const reader = new RunLogs({ directory: two, logger: quiet, shared });
    const log = await writer.open("run-1");
    expect(log.location).toMatch(/^shared:\d{8}\/run-1-[0-9a-f]{8}$/);
    expect(await reader.readFrom(log.location, 0)).toBeUndefined();

    await log.write("stdout", "first");
    await new Promise((resolve) => setTimeout(resolve, 50));
    await log.write("stdout", "second");
    await new Promise((resolve) => setTimeout(resolve, 50));
    const live = await reader.readFrom(log.location, 0);
    expect(live?.lines.map((line) => line.line)).toEqual(["first", "second"]);
    // The server that writes it reads its own file, at once.
    await log.write("stderr", "third");
    expect((await writer.readFrom(log.location, 0))?.lines).toHaveLength(3);

    await log.close();
    const names = [...shared.objects.keys()];
    expect(names).toHaveLength(1);
    expect(names[0]).toMatch(/^log-\d{8}-run-1-[0-9a-f]{8}$/);
    const whole = await reader.readFrom(log.location, live?.next ?? 0);
    expect(whole?.lines.map((line) => line.line)).toEqual(["third"]);
    const all = [];
    for await (const line of (await reader.read(log.location)) ?? []) all.push(line.line);
    expect(all).toEqual(["first", "second", "third"]);
  });

  it("deletes the logs of old days from the storage too", async () => {
    const shared = storage();
    await shared.put("log-20200101-run-1-aaaaaaaa", { open: () => [Buffer.from("x")] });
    await shared.put("log-29990101-run-2-bbbbbbbb", { open: () => [Buffer.from("x")] });
    const logs = new RunLogs({ directory: one, logger: quiet, shared, keepDays: 30 });
    expect(await logs.prune()).toBe(1);
    expect([...shared.objects.keys()]).toEqual(["log-29990101-run-2-bbbbbbbb"]);
  });
});
