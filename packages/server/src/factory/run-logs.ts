import { createReadStream } from "node:fs";
import { type FileHandle, mkdir, open, readdir, rm, stat } from "node:fs/promises";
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
}

export interface RunLogWriter {
  readonly location: string;
  write(stream: RunLogLine["stream"], line: string): Promise<void>;
  close(): Promise<void>;
}

const LOCATION = /^file:([A-Za-z0-9_-]+\.ndjson)$/;
const NEWLINE = 0x0a;
const FILE = /^[A-Za-z0-9_-]+\.ndjson$/;

/**
 * The full output of runs, one file of JSON lines per run. A log that cannot
 * be written never stops a run: the problem is reported once and the rest of
 * the log is lost.
 */
export class RunLogs {
  readonly #options: Required<RunLogsOptions>;

  constructor(options: RunLogsOptions) {
    const maxBytes = options.maxBytes ?? 20 * 1024 * 1024;
    this.#options = {
      keepDays: 90,
      ...options,
      maxBytes,
      tailBytes: Math.min(options.tailBytes ?? 1024 * 1024, Math.floor(maxBytes / 2)),
    };
  }

  /** Starts a run's log, from the beginning: whoever follows a run again gets all its output again. */
  async open(runId: string): Promise<RunLogWriter> {
    const name = `${runId}.ndjson`;
    if (!FILE.test(name)) throw new Error(`bad run id: ${runId}`);
    const { directory, logger, maxBytes, tailBytes } = this.#options;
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

    return {
      location: `file:${name}`,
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
        await attempt(async () => {
          if (dropped > 0) {
            await file?.appendFile(entry("nightmill", `${dropped} lines left out: log too long`));
          }
          await file?.appendFile(tail.map(({ text }) => text).join(""));
          await file?.close();
        });
        file = undefined;
        tail = [];
      },
    };
  }

  /** The lines of a log, or undefined if it was deleted. Works while the run goes on. */
  async read(location: string): Promise<AsyncIterable<RunLogLine> | undefined> {
    const name = LOCATION.exec(location)?.[1];
    if (name === undefined) throw new Error(`unsupported log location: ${location}`);
    const file = path.join(this.#options.directory, name);
    try {
      await stat(file);
    } catch (error) {
      if ((error as { code?: string }).code === "ENOENT") return undefined;
      throw error;
    }
    return lines(file);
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
    const name = LOCATION.exec(location)?.[1];
    if (name === undefined) throw new Error(`unsupported log location: ${location}`);
    let file: FileHandle;
    try {
      file = await open(path.join(this.#options.directory, name), "r");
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
    } finally {
      await file.close();
    }
  }

  /** Deletes the logs that are older than `keepDays`. */
  async prune(now = Date.now()): Promise<number> {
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
