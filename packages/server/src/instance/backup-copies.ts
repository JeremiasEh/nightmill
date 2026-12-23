import { stat } from "node:fs/promises";
import { join } from "node:path";
import type { Logger } from "@nightmill/sdk";
import type { CopiesView } from "../api/types.js";
import { listBackups, NAME } from "./backups.js";
import { ENCRYPTED, encryptedFile } from "./copy-crypto.js";
import { type ObjectSource, type S3Bucket, S3Error, type S3Location } from "./s3.js";

/** Somewhere backups are copied to. S3 for now; others can follow. */
export interface CopyTarget {
  /** For people, such as `s3://bucket/nightmill/`. */
  readonly where: string;
  /** The names of the copies there. */
  list(): Promise<string[]>;
  put(name: string, source: ObjectSource): Promise<void>;
  /** What was put there; undefined if it is not there. */
  get(name: string): Promise<Buffer | undefined>;
  delete(name: string): Promise<void>;
  /** Throws unless copies can be written, listed and deleted. */
  check(): Promise<void>;
}

export class S3Target implements CopyTarget {
  readonly where: string;
  readonly #bucket: Pick<S3Bucket, "list" | "put" | "putText" | "get" | "delete">;
  readonly #prefix: string;

  constructor(
    bucket: Pick<S3Bucket, "list" | "put" | "putText" | "get" | "delete">,
    location: Pick<S3Location, "bucket">,
    prefix: string,
  ) {
    this.#bucket = bucket;
    this.#prefix = prefix;
    this.where = `s3://${location.bucket}/${prefix}`;
  }

  async list(): Promise<string[]> {
    return (await this.#bucket.list(this.#prefix))
      .map((object) => object.key.slice(this.#prefix.length))
      .filter((name) => !name.includes("/"));
  }

  async put(name: string, source: ObjectSource): Promise<void> {
    // An hour is enough for 5 GB at 12 Mbit/s.
    await this.#bucket.put(this.#prefix + name, source, AbortSignal.timeout(3600_000));
  }

  async get(name: string): Promise<Buffer | undefined> {
    return this.#bucket.get(this.#prefix + name);
  }

  async delete(name: string): Promise<void> {
    await this.#bucket.delete(this.#prefix + name);
  }

  async check(): Promise<void> {
    const name = `${this.#prefix}.nightmill-check`;
    await this.#bucket.putText(name, "nightmill checks that it may write here\n");
    await this.#bucket.list(this.#prefix);
    await this.#bucket.delete(name);
  }
}

/** Backups are made once a day; a copy should follow within the hour. */
const EVERY_MS = 15 * 60_000;

/**
 * Copies the deployment's backups to a target, encrypted (see
 * `copy-crypto.ts`), and keeps the latest `keep` there: the copies it made,
 * never other objects.
 */
export class BackupCopies {
  readonly #directory: string;
  readonly #target: CopyTarget;
  readonly #keep: number;
  readonly #secretsKey: Buffer;
  readonly #logger: Logger;
  #status: CopiesView;
  #running: Promise<CopiesView> | undefined;
  #timer: NodeJS.Timeout | undefined;

  constructor(options: {
    directory: string;
    target: CopyTarget;
    keep: number;
    /** What the copies are encrypted with. */
    secretsKey: Buffer;
    logger: Logger;
  }) {
    this.#secretsKey = options.secretsKey;
    this.#directory = options.directory;
    this.#target = options.target;
    this.#keep = options.keep;
    this.#logger = options.logger;
    this.#status = { where: options.target.where, keep: options.keep, copies: [] };
  }

  status(): CopiesView {
    return this.#status;
  }

  /** Copies now, unless a copy is running: then that one's result. */
  run(): Promise<CopiesView> {
    this.#running ??= this.#copy().finally(() => {
      this.#running = undefined;
    });
    return this.#running;
  }

  start(): void {
    void this.run();
    this.#timer = setInterval(() => void this.run(), EVERY_MS);
    this.#timer.unref();
  }

  stop(): void {
    clearInterval(this.#timer);
  }

  async #copy(): Promise<CopiesView> {
    const checkedAt = new Date().toISOString();
    try {
      const local = ((await listBackups(this.#directory, Number.POSITIVE_INFINITY)) ?? []).filter(
        (backup) => backup.kind !== "failed",
      );
      // By the backup's name; there, each has `ENCRYPTED` after it.
      const there = new Set(
        (await this.#target.list())
          .filter((name) => name.endsWith(ENCRYPTED))
          .map((name) => name.slice(0, -ENCRYPTED.length))
          .filter((name) => NAME.test(name)),
      );
      // Names begin with their kind, then the time: newest first by time alone.
      const byTime = (a: string, b: string) => timeOf(b).localeCompare(timeOf(a));
      const wanted = [...new Set([...local.map((backup) => backup.name), ...there])]
        .sort(byTime)
        .slice(0, this.#keep);
      for (const name of [...wanted].reverse()) {
        if (there.has(name)) continue;
        try {
          const path = join(this.#directory, name);
          const { size } = await stat(path);
          await this.#target.put(
            name + ENCRYPTED,
            encryptedFile(path, name, this.#secretsKey, size),
          );
        } catch (error) {
          // Removed here meanwhile, as the oldest are.
          if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
          throw error;
        }
        there.add(name);
        this.#logger.info("backup copied", { backup: name, to: this.#target.where });
      }
      for (const name of there) {
        if (wanted.includes(name)) continue;
        await this.#target.delete(name + ENCRYPTED);
        there.delete(name);
      }
      this.#status = {
        where: this.#target.where,
        keep: this.#keep,
        checkedAt,
        copies: [...there]
          .sort(byTime)
          .map((name) => ({ name: name + ENCRYPTED, at: dateOf(name) })),
      };
    } catch (error) {
      const message = error instanceof S3Error ? error.message : (error as Error).message;
      this.#logger.warn("backups not copied", { to: this.#target.where, reason: message });
      this.#status = { ...this.#status, checkedAt, error: message };
    }
    return this.#status;
  }
}

function timeOf(name: string): string {
  return /\d{8}T\d{6}Z/.exec(name)?.[0] ?? "";
}

function dateOf(name: string): string {
  const time = timeOf(name);
  return `${time.slice(0, 4)}-${time.slice(4, 6)}-${time.slice(6, 8)}T${time.slice(9, 11)}:${time.slice(11, 13)}:${time.slice(13, 15)}Z`;
}
