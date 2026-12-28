import { randomBytes } from "node:crypto";
import { createReadStream } from "node:fs";
import { type FileHandle, mkdir, open, readdir, readFile, rm, stat } from "node:fs/promises";
import path from "node:path";
import type { Logger } from "@nightmill/sdk";

export interface RunLogLine {
  /** When nightmill received the line. */
  time: string;
  /** `nightmill` for remarks of nightmill itself, such as how the run ended. */
  stream: "stdout" | "stderr" | "nightmill";
  line: string;
}

export interface RunLogsOptions {
  directory: string;
  logger: Logger;
  /** A longer log loses its middle: the beginning and the last lines are kept. Default 20 MiB. */
  maxBytes?: number;
  /** How much of `maxBytes` is for the last lines. Default 1 MiB, at most half. */
  tailBytes?: number;
  /** Logs are deleted this many days after their run. Default 90. */
  keepDays?: number;
  /**
   * Storage that servers share: each log also goes there, in parts every
   * `flushMs` while the run goes on and whole at its end, so that every
   * server can show it.
   */
  shared?: SharedLogStorage | undefined;
  /** Default 5 seconds. */
  flushMs?: number;
}

/** What the logs need of shared storage (a `CopyTarget`). */
export interface SharedLogStorage {
  list(): Promise<string[]>;
  put(name: string, source: { bytes: number; open(): Iterable<Buffer> }): Promise<void>;
  get(name: string): Promise<Buffer | undefined>;
  delete(name: string): Promise<void>;
}

export interface RunLogWriter {
  readonly location: string;
  write(stream: RunLogLine["stream"], line: string): Promise<void>;
  close(): Promise<void>;
}

const LOCATION = /^file:([A-Za-z0-9_-]+\.ndjson)$/;
/** In shared storage: the day it began, and the run's id with the writer's. */
const SHARED = /^shared:(\d{8})\/([A-Za-z0-9_-]+)$/;
const SHARED_NAME = /^log-(\d{8})-/;
const CACHE_BYTES = 64 * 1024 * 1024;
const NEWLINE = 0x0a;
const FILE = /^[A-Za-z0-9_-]+\.ndjson$/;

/**
 * The full output of runs, one file of JSON lines per run. A log that cannot
 * be written never stops a run: the problem is reported once and the rest of
 * the log is lost.
 */
export class RunLogs {
  readonly #options: Required<Omit<RunLogsOptions, "shared">>;
  readonly #shared: SharedLogStorage | undefined;
  /** Logs of other servers as read from shared storage, newest last. */
  readonly #cache = new Map<string, { buffer: Buffer; next: number; whole: boolean }>();

  constructor(options: RunLogsOptions) {
    const maxBytes = options.maxBytes ?? 20 * 1024 * 1024;
    const { shared, ...rest } = options;
    this.#shared = shared;
    this.#options = {
      keepDays: 90,
      flushMs: 5000,
      ...rest,
      maxBytes,
      tailBytes: Math.min(options.tailBytes ?? 1024 * 1024, Math.floor(maxBytes / 2)),
    };
  }

  /** Starts a run's log, from the beginning: whoever follows a run again gets all its output again. */
  async open(runId: string): Promise<RunLogWriter> {
    if (!FILE.test(`${runId}.ndjson`)) throw new Error(`bad run id: ${runId}`);
    const shared = this.#shared;
    // In shared storage, each writer its own: a run followed again starts a new log.
    const base = shared ? `${runId}-${randomBytes(4).toString("hex")}` : runId;
    const day = new Date().toISOString().slice(0, 10).replaceAll("-", "");
    const name = `${base}.ndjson`;
    const { directory, logger, maxBytes, tailBytes, flushMs } = this.#options;
    const upload = shared && new Upload(shared, `log-${day}-${base}`, runId, logger);
    const headBytes = maxBytes - tailBytes;

    let file: FileHandle | undefined;
    const attempt = async (action: () => Promise<void>) => {
      try {
        await action();
      } catch (error) {
        logger.warn("cannot write the run's log; the rest of it is lost", {
          runId,
          reason: error instanceof Error ? error.message : String(error),
        });
        const broken = file;
        file = undefined;
        await broken?.close().catch(() => {});
      }
    };
    await attempt(async () => {
      await mkdir(directory, { recursive: true, mode: 0o700 });
      file = await open(path.join(directory, name), "w", 0o600);
    });

    let written = 0;
    let full = false;
    let tail: { text: string; bytes: number }[] = [];
    let held = 0;
    let dropped = 0;
    const entry = (stream: RunLogLine["stream"], line: string) =>
      `${JSON.stringify({ time: new Date().toISOString(), stream, line } satisfies RunLogLine)}\n`;

    const timer = upload && setInterval(() => void upload.flush(), flushMs);
    timer?.unref();
    return {
      location: upload ? `shared:${day}/${base}` : `file:${name}`,
      write: async (stream, line) => {
        if (file === undefined) return;
        const text = entry(stream, line);
        const bytes = Buffer.byteLength(text);
        full ||= written + bytes > headBytes;
        if (!full) {
          written += bytes;
          await attempt(async () => {
            await file?.appendFile(text);
          });
          if (file !== undefined) upload?.add(text);
          return;
        }
        tail.push({ text, bytes });
        held += bytes;
        while (held > tailBytes && tail.length > 1) {
          held -= (tail.shift() as { bytes: number }).bytes;
          dropped++;
        }
      },
      close: async () => {
        clearInterval(timer);
        await attempt(async () => {
          if (dropped > 0) {
            await file?.appendFile(entry("nightmill", `${dropped} lines left out: log too long`));
          }
          await file?.appendFile(tail.map(({ text }) => text).join(""));
          await file?.close();
        });
        file = undefined;
        tail = [];
        await upload?.finish(path.join(directory, name));
      },
    };
  }

  /** A shared log: on this server if it wrote it, else from shared storage. */
  async #content(
    day: string,
    base: string,
  ): Promise<{ file: string } | { buffer: Buffer } | undefined> {
    const file = path.join(this.#options.directory, `${base}.ndjson`);
    try {
      await stat(file);
      return { file };
    } catch {}
    const shared = this.#shared;
    if (shared === undefined) return undefined;
    const prefix = `log-${day}-${base}`;
    let cached = this.#cache.get(base);
    if (cached?.whole) {
      this.#cache.delete(base);
      this.#cache.set(base, cached);
      return { buffer: cached.buffer };
    }
    cached ??= { buffer: Buffer.alloc(0), next: 0, whole: false };
    const parts: Buffer[] = [cached.buffer];
    for (;;) {
      const part = await shared.get(`${prefix}-${cached.next}`);
      if (part === undefined) break;
      parts.push(part);
      cached.next++;
    }
    cached.buffer = Buffer.concat(parts);
    // The parts go once the whole log is there.
    const whole = await shared.get(prefix);
    if (whole !== undefined) cached = { buffer: whole, next: 0, whole: true };
    else if (cached.next === 0) return undefined;
    this.#cache.delete(base);
    this.#cache.set(base, cached);
    let total = 0;
    for (const [key, entry] of [...this.#cache].reverse()) {
      total += entry.buffer.length;
      if (total > CACHE_BYTES && key !== base) this.#cache.delete(key);
    }
    return { buffer: cached.buffer };
  }

  async #where(location: string) {
    const shared = SHARED.exec(location);
    if (shared) return this.#content(shared[1] as string, shared[2] as string);
    const name = LOCATION.exec(location)?.[1];
    if (name === undefined) throw new Error(`unsupported log location: ${location}`);
    const file = path.join(this.#options.directory, name);
    try {
      await stat(file);
    } catch (error) {
      if ((error as { code?: string }).code === "ENOENT") return undefined;
      throw error;
    }
    return { file };
  }

  /** The lines of a log, or undefined if it was deleted. Works while the run goes on. */
  async read(location: string): Promise<AsyncIterable<RunLogLine> | undefined> {
    const where = await this.#where(location);
    if (where === undefined) return undefined;
    if ("file" in where) return lines(where.file);
    return (async function* () {
      yield* where.buffer.toString("utf8").split("\n").flatMap(parse);
    })();
  }

  /**
   * The complete lines from a position on, at least one if there is one, and
   * the position to go on from. A position that does not fit the file, because
   * the log was started again, counts as the beginning.
   */
  async readFrom(
    location: string,
    position: number,
    maxBytes = 512 * 1024,
  ): Promise<{ start: number; lines: RunLogLine[]; next: number; more: boolean } | undefined> {
    const where = await this.#where(location);
    if (where === undefined) return undefined;
    if ("buffer" in where) {
      const { buffer } = where;
      return slice(
        buffer.length,
        async (at, length) => buffer.subarray(at, Math.min(at + length, buffer.length)),
        position,
        maxBytes,
      );
    }
    let file: FileHandle;
    try {
      file = await open(where.file, "r");
    } catch (error) {
      if ((error as { code?: string }).code === "ENOENT") return undefined;
      throw error;
    }
    try {
      const { size } = await file.stat();
      const readAt = async (at: number, length: number) => {
        const buffer = Buffer.alloc(Math.max(0, Math.min(length, size - at)));
        const { bytesRead } = await file.read(buffer, 0, buffer.length, at);
        return buffer.subarray(0, bytesRead);
      };
      return await slice(size, readAt, position, maxBytes);
    } finally {
      await file.close();
    }
  }

  /** Deletes the logs that are older than `keepDays`. */
  async prune(now = Date.now()): Promise<number> {
    let deleted = await this.#pruneFiles(now);
    const shared = this.#shared;
    if (shared === undefined) return deleted;
    // By the day the log began, and a day more: a run may go on past midnight.
    const oldest = new Date(now - (this.#options.keepDays + 1) * 24 * 3600 * 1000)
      .toISOString()
      .slice(0, 10)
      .replaceAll("-", "");
    for (const name of await shared.list()) {
      const day = SHARED_NAME.exec(name)?.[1];
      if (day === undefined || day >= oldest) continue;
      await shared.delete(name);
      deleted++;
    }
    return deleted;
  }

  async #pruneFiles(now: number): Promise<number> {
    const { directory, keepDays } = this.#options;
    const names = await readdir(directory).catch((error: { code?: string }) => {
      if (error.code === "ENOENT") return [];
      throw error;
    });
    let deleted = 0;
    for (const name of names) {
      if (!FILE.test(name)) continue;
      const file = path.join(directory, name);
      if (now - (await stat(file)).mtimeMs <= keepDays * 24 * 3600 * 1000) continue;
      await rm(file, { force: true });
      deleted++;
    }
    return deleted;
  }
}

/**
 * The complete lines from a position on, of content of `size` bytes. A
 * position that does not fit counts as the beginning.
 */
async function slice(
  size: number,
  readAt: (at: number, length: number) => Promise<Buffer>,
  position: number,
  maxBytes: number,
): Promise<{ start: number; lines: RunLogLine[]; next: number; more: boolean }> {
  const fits =
    position === 0 || (position <= size && (await readAt(position - 1, 1))[0] === NEWLINE);
  const start = fits ? position : 0;
  let length = maxBytes;
  let chunk = await readAt(start, length);
  while (!chunk.includes(NEWLINE) && start + length < size) {
    length *= 2;
    chunk = await readAt(start, length);
  }
  const complete = chunk.subarray(0, chunk.lastIndexOf(NEWLINE) + 1);
  const next = start + complete.length;
  const texts = complete.toString("utf8").split("\n").slice(0, -1);
  return { start, lines: texts.flatMap(parse), next, more: complete.length > 0 && next < size };
}

/**
 * A log on its way to shared storage: what came since the last part, as the
 * next part; at the end the whole log, and the parts go. A part that cannot be
 * put is tried again with the next.
 */
class Upload {
  readonly #storage: SharedLogStorage;
  readonly #prefix: string;
  readonly #runId: string;
  readonly #logger: Logger;
  #pending: string[] = [];
  #parts = 0;
  #busy: Promise<void> = Promise.resolve();
  #warned = false;

  constructor(storage: SharedLogStorage, prefix: string, runId: string, logger: Logger) {
    this.#storage = storage;
    this.#prefix = prefix;
    this.#runId = runId;
    this.#logger = logger;
  }

  add(text: string): void {
    this.#pending.push(text);
  }

  flush(): Promise<void> {
    this.#busy = this.#busy.then(() => this.#flush());
    return this.#busy;
  }

  async #flush(): Promise<void> {
    if (this.#pending.length === 0) return;
    const bytes = Buffer.from(this.#pending.join(""));
    try {
      await this.#storage.put(`${this.#prefix}-${this.#parts}`, {
        bytes: bytes.length,
        open: () => [bytes],
      });
      this.#pending = [];
      this.#parts++;
    } catch (error) {
      this.#warn(error);
    }
  }

  /** The whole log from `file`, then without the parts. */
  async finish(file: string): Promise<void> {
    await this.#busy;
    let whole: Buffer;
    try {
      whole = await readFile(file);
    } catch {
      await this.flush();
      return;
    }
    try {
      await this.#storage.put(this.#prefix, { bytes: whole.length, open: () => [whole] });
    } catch (error) {
      this.#warn(error);
      await this.flush();
      return;
    }
    for (let part = 0; part < this.#parts; part++) {
      await this.#storage.delete(`${this.#prefix}-${part}`).catch(() => {});
    }
  }

  #warn(error: unknown): void {
    if (this.#warned) return;
    this.#warned = true;
    this.#logger.warn(
      "cannot put the run's log into the shared storage; other servers see it later",
      {
        runId: this.#runId,
        reason: error instanceof Error ? error.message : String(error),
      },
    );
  }
}

function parse(text: string): RunLogLine[] {
  try {
    return [JSON.parse(text) as RunLogLine];
  } catch {
    return []; // A line that is being written, or was cut off by a crash.
  }
}

/** Splits at `\n` only: `node:readline` also splits at U+2028, which JSON does not escape. */
async function* lines(file: string): AsyncGenerator<RunLogLine> {
  let pending = "";
  for await (const chunk of createReadStream(file, "utf8")) {
    const parts = (pending + chunk).split("\n");
    pending = parts.pop() ?? "";
    for (const part of parts) yield* parse(part);
  }
  yield* parse(pending);
}
