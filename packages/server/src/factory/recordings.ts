import type { GitMirror } from "@nightmill/git";
import type { Logger, RepoRef } from "@nightmill/sdk";
import type { Pool } from "pg";

/** Where recordings go when not in the git copies: such as S3, Azure Blob Storage or WebDAV. */
export interface RecordingStorage {
  /** For people, such as `s3://bucket/recordings/`. */
  readonly where: string;
  put(name: string, source: { bytes: number; open(): Iterable<Buffer> }): Promise<void>;
  get(name: string): Promise<Buffer | undefined>;
  delete(name: string): Promise<void>;
}

/** A file a run recorded, as `runs.recordings` lists it. */
export interface RecordedFile {
  path: string;
  bytes: number;
  /** Its name in the storage; without it, it is in the git copy. */
  stored?: string;
}

export interface RecordingsOptions {
  pool: Pool;
  mirror: GitMirror;
  /** The repository of a project, to find what is kept in its git copy. */
  repoOf: (projectId: string) => Promise<RepoRef>;
  logger: Logger;
  /** Days after the ticket is over; 0 lets go of them at once. */
  keepDays: number;
  /** Without it, they stay in the git copies. */
  storage?: RecordingStorage | undefined;
}

/**
 * What test suites recorded, such as videos of a ticket's screens: kept for
 * the review page, the latest of each stage, until some days after the
 * ticket is over. In the git copy of the repository at first; with storage
 * elsewhere, moved there.
 */
export class Recordings {
  readonly #options: RecordingsOptions;
  #pruning: Promise<number> | undefined;

  constructor(options: RecordingsOptions) {
    this.#options = options;
  }

  get keepDays(): number {
    return this.#options.keepDays;
  }

  /** For people: where they are kept. */
  get where(): string | undefined {
    return this.#options.storage?.where;
  }

  /**
   * Keeps what a run recorded, from its result bundle. Earlier recordings of
   * the ticket's stage go: the review page shows only the latest.
   */
  async keep(input: {
    repo: RepoRef;
    runId: string;
    ticketId: string;
    stage: string;
    bundle: Buffer;
    branch: string;
    base: string;
    folders: string[];
  }): Promise<RecordedFile[]> {
    const { mirror, pool, storage, logger } = this.#options;
    const { repo, runId } = input;
    const found = await mirror.importRecordings(repo, input);
    if (found.length === 0) return [];
    let files: RecordedFile[] = found;
    if (storage !== undefined) {
      const put: string[] = [];
      try {
        files = [];
        for (const [index, file] of found.entries()) {
          const bytes = await mirror.recording(repo, runId, file.path);
          if (bytes === undefined) continue;
          const extension = /\.([A-Za-z0-9]+)$/.exec(file.path)?.[1]?.toLowerCase() ?? "bin";
          const name = `recording-${runId}-${index + 1}.${extension}`;
          await storage.put(name, { bytes: bytes.length, open: () => [bytes] });
          put.push(name);
          files.push({ ...file, stored: name });
        }
        await mirror.dropRecordings(repo, runId).catch(() => {});
      } catch (error) {
        // They stay in the git copy, as without storage.
        logger.warn("cannot move recordings to their storage; they stay on this server", {
          runId,
          where: storage.where,
          reason: (error as Error).message,
        });
        for (const name of put) await storage.delete(name).catch(() => {});
        files = found;
      }
    }
    await pool.query("update runs set recordings = $2 where id = $1", [
      runId,
      JSON.stringify(files),
    ]);
    const { rowCount } = await pool.query(
      `update runs set recordings_expire_at = now()
       where ticket_id = $1 and stage = $2 and id <> $3 and recordings is not null`,
      [input.ticketId, input.stage, runId],
    );
    if ((rowCount ?? 0) > 0) void this.prune();
    return files;
  }

  /** A file a run recorded, if it is still kept. */
  async read(
    repo: RepoRef,
    runId: string,
    file: Pick<RecordedFile, "path" | "stored">,
  ): Promise<Buffer | undefined> {
    if (file.stored === undefined) return this.#options.mirror.recording(repo, runId, file.path);
    return this.#options.storage?.get(file.stored);
  }

  /** The ticket is done or cancelled: its recordings go `keepDays` later. */
  async ticketOver(ticketId: string): Promise<void> {
    await this.#options.pool.query(
      `update runs set recordings_expire_at = now() + make_interval(days => $2)
       where ticket_id = $1 and recordings is not null and recordings_expire_at is null`,
      [ticketId, this.#options.keepDays],
    );
    if (this.#options.keepDays === 0) await this.prune();
  }

  /** Lets go of the recordings that are due; returns how many runs' went. */
  prune(): Promise<number> {
    this.#pruning ??= this.#prune().finally(() => {
      this.#pruning = undefined;
    });
    return this.#pruning;
  }

  async #prune(): Promise<number> {
    const { pool, mirror, storage, repoOf, logger } = this.#options;
    const { rows } = await pool.query<{ id: string; project: string; files: RecordedFile[] }>(
      `select r.id, t.project_id as project, r.recordings as files
       from runs r join tickets t on t.id = r.ticket_id
       where r.recordings_expire_at <= now() and r.recordings is not null
       order by r.recordings_expire_at limit 500`,
    );
    let gone = 0;
    for (const { id, project, files } of rows) {
      try {
        const elsewhere = files.flatMap(({ stored }) => (stored === undefined ? [] : [stored]));
        if (elsewhere.length > 0 && storage === undefined) {
          logger.warn("recordings stay in storage that is no longer set up", {
            runId: id,
            files: elsewhere,
          });
        }
        for (const name of storage === undefined ? [] : elsewhere) {
          await storage?.delete(name).catch((error: Error & { status?: number }) => {
            if (error.status !== 404) throw error;
          });
        }
        if (files.some(({ stored }) => stored === undefined)) {
          const repo = await repoOf(project).catch(() => undefined);
          if (repo !== undefined) await mirror.dropRecordings(repo, id).catch(() => {});
        }
      } catch (error) {
        // Tried again with the next round.
        logger.warn("cannot delete recordings", { runId: id, reason: (error as Error).message });
        continue;
      }
      await pool.query(
        "update runs set recordings = null, recordings_expire_at = null where id = $1",
        [id],
      );
      gone++;
    }
    return gone;
  }

  /** What is kept now. */
  async summary(): Promise<{ runs: number; files: number; bytes: number }> {
    const { rows } = await this.#options.pool.query<{ runs: number; files: number; bytes: string }>(
      `select count(distinct r.id)::int as runs, count(f)::int as files,
              coalesce(sum((f->>'bytes')::bigint), 0) as bytes
       from runs r, jsonb_array_elements(r.recordings) f
       where r.recordings is not null`,
    );
    const row = rows[0];
    return { runs: row?.runs ?? 0, files: row?.files ?? 0, bytes: Number(row?.bytes ?? 0) };
  }
}
