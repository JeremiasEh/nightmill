import { GitMirror, type GitMirrorOptions } from "@nightmill/git";
import type { GitRemote, Logger, RepoRef } from "@nightmill/sdk";
import type { SharedLogStorage } from "../factory/run-logs.js";

type ImportInput = Parameters<GitMirror["importResults"]>[1];

/** A run's result as kept in shared storage: what `importResults` takes, for another server. */
interface KeptResult {
  repo: RepoRef;
  branch: string;
  base: string;
  others: { name: string; repo: RepoRef; base: string }[];
}

const RESULT = /^result-([A-Za-z0-9_-]+)\.json$/;
/** How often a server looks for results of other servers that it lacks, per repository. */
const LOOK_MS = 5000;

const same = (one: RepoRef, other: RepoRef) => one.host === other.host && one.path === other.path;

/**
 * The git copies of one server, for servers without a shared directory: run
 * results also go to shared storage, until they are pushed or dropped. A
 * commit this server lacks is looked for there: the results of the
 * repository that are not here are taken in, after a fetch of what they build
 * on, if it is missing too.
 */
export class SharedMirror extends GitMirror {
  readonly #storage: SharedLogStorage;
  readonly #remote: (repo: RepoRef) => Promise<GitRemote>;
  readonly #logger: Logger;
  readonly #looked = new Map<string, number>();
  readonly #taking = new Map<string, Promise<void>>();

  constructor(
    options: GitMirrorOptions,
    shared: {
      storage: SharedLogStorage;
      /** A remote for a repository, to fetch what a result builds on. */
      remote: (repo: RepoRef) => Promise<GitRemote>;
      logger: Logger;
    },
  ) {
    super(options);
    this.#storage = shared.storage;
    this.#remote = shared.remote;
    this.#logger = shared.logger;
  }

  override async importResults(repo: RepoRef, input: ImportInput) {
    const imported = await super.importResults(repo, input);
    const kept: KeptResult = {
      repo,
      branch: input.branch,
      base: input.base,
      others: (input.others ?? []).map(({ name, repo, base }) => ({ name, repo, base })),
    };
    const meta = Buffer.from(JSON.stringify(kept));
    try {
      // The bundle first: a description without it would be taken for a broken result.
      await this.#storage.put(`result-${input.runId}.bundle`, {
        bytes: input.bundle.length,
        open: () => [input.bundle],
      });
      await this.#storage.put(`result-${input.runId}.json`, {
        bytes: meta.length,
        open: () => [meta],
      });
    } catch (error) {
      await super.dropResult(repo, input.runId).catch(() => {});
      for (const other of kept.others)
        await super.dropResult(other.repo, input.runId).catch(() => {});
      throw new Error(
        `cannot keep the result in the shared storage: ${error instanceof Error ? error.message : error}`,
      );
    }
    return imported;
  }

  override async result(repo: RepoRef, runId: string): Promise<string | undefined> {
    // No copy yet: none here.
    const here = await super.result(repo, runId).catch(() => undefined);
    if (here !== undefined) return here;
    await this.#take(repo, true);
    return super.result(repo, runId);
  }

  override async dropResult(repo: RepoRef, runId: string): Promise<void> {
    await super.dropResult(repo, runId);
    await this.#storage.delete(`result-${runId}.json`).catch(() => {});
    await this.#storage.delete(`result-${runId}.bundle`).catch(() => {});
  }

  override async hasCommit(repo: RepoRef, commit: string): Promise<boolean> {
    if (await super.hasCommit(repo, commit).catch(() => false)) return true;
    await this.#take(repo);
    return super.hasCommit(repo, commit);
  }

  override async files(repo: RepoRef, commit: string) {
    await this.#ensure(repo, commit);
    return super.files(repo, commit);
  }

  override async archive(repo: RepoRef, commit: string, directory: string) {
    await this.#ensure(repo, commit);
    return super.archive(repo, commit, directory);
  }

  override async mergeBase(repo: RepoRef, one: string, other: string) {
    await this.#ensure(repo, one, other);
    return super.mergeBase(repo, one, other);
  }

  override async conflicts(repo: RepoRef, one: string, other: string) {
    await this.#ensure(repo, one, other);
    return super.conflicts(repo, one, other);
  }

  override async commits(repo: RepoRef, to: string, options: Parameters<GitMirror["commits"]>[2]) {
    await this.#ensure(repo, to, options.from);
    return super.commits(repo, to, options);
  }

  override async isAncestor(repo: RepoRef, ancestor: string, commit: string) {
    await this.#ensure(repo, ancestor, commit);
    return super.isAncestor(repo, ancestor, commit);
  }

  override async changedPaths(repo: RepoRef, from: string, to: string) {
    await this.#ensure(repo, from, to);
    return super.changedPaths(repo, from, to);
  }

  override async changedFiles(repo: RepoRef, from: string, to: string) {
    await this.#ensure(repo, from, to);
    return super.changedFiles(repo, from, to);
  }

  override async patch(repo: RepoRef, from: string, to: string, maxBytes: number) {
    await this.#ensure(repo, from, to);
    return super.patch(repo, from, to, maxBytes);
  }

  override async push(repo: RepoRef, remote: GitRemote, input: Parameters<GitMirror["push"]>[2]) {
    await this.#ensure(repo, input.sha);
    return super.push(repo, remote, input);
  }

  override async commitFiles(repo: RepoRef, input: Parameters<GitMirror["commitFiles"]>[1]) {
    await this.#ensure(repo, input.parent);
    return super.commitFiles(repo, input);
  }

  override async bundle(repo: RepoRef, input: Parameters<GitMirror["bundle"]>[1]) {
    await this.#ensure(repo, input.at);
    for (const other of input.borrow ?? []) await this.#take(other);
    return super.bundle(repo, input);
  }

  async #ensure(repo: RepoRef, ...commits: (string | undefined)[]): Promise<void> {
    for (const commit of commits) {
      if (commit === undefined) continue;
      // No copy yet counts as missing; a bad commit id fails later, in the mirror itself.
      if (!(await super.hasCommit(repo, commit).catch(() => false))) {
        await this.#take(repo);
        return;
      }
    }
  }

  /** Takes in the results of `repo` that other servers kept; at most every few seconds unless `now`. */
  #take(repo: RepoRef, now = false): Promise<void> {
    const key = `${repo.host}/${repo.path}`;
    const running = this.#taking.get(key);
    if (running !== undefined) return running;
    if (!now && Date.now() - (this.#looked.get(key) ?? 0) < LOOK_MS) return Promise.resolve();
    this.#looked.set(key, Date.now());
    const taking = this.#takeAll(repo).finally(() => this.#taking.delete(key));
    this.#taking.set(key, taking);
    return taking;
  }

  async #takeAll(repo: RepoRef): Promise<void> {
    let names: string[];
    try {
      names = await this.#storage.list();
    } catch (error) {
      this.#logger.warn("cannot list the results in the shared storage", {
        reason: error instanceof Error ? error.message : String(error),
      });
      return;
    }
    for (const name of names) {
      const runId = RESULT.exec(name)?.[1];
      if (runId === undefined) continue;
      try {
        const text = await this.#storage.get(name);
        if (text === undefined) continue;
        const kept = JSON.parse(text.toString("utf8")) as KeptResult;
        const repos = [kept.repo, ...kept.others.map((other) => other.repo)];
        if (!repos.some((one) => same(one, repo))) continue;
        if ((await super.result(kept.repo, runId).catch(() => undefined)) !== undefined) continue;
        const bundle = await this.#storage.get(`result-${runId}.bundle`);
        if (bundle === undefined) continue;
        for (const [one, base] of [
          [kept.repo, kept.base],
          ...kept.others.map((other) => [other.repo, other.base] as const),
        ] as const) {
          if (!(await super.hasCommit(one, base).catch(() => false))) {
            await super.sync(one, await this.#remote(one));
          }
        }
        await super.importResults(kept.repo, {
          runId,
          bundle,
          branch: kept.branch,
          base: kept.base,
          ...(kept.others.length > 0 && { others: kept.others }),
        });
        this.#logger.info("took in a run result of another server", { runId });
      } catch (error) {
        this.#logger.warn("cannot take in a run result of another server", {
          runId,
          reason: error instanceof Error ? error.message : String(error),
        });
      }
    }
  }
}
