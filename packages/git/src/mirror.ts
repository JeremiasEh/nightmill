import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import type { GitRemote, RepoRef } from "@nightmill/sdk";

/** Git failed. The message never contains credentials: they travel in the environment. */
export class GitError extends Error {
  constructor(
    message: string,
    readonly stderr: string,
    /** How git exited, if it ran. */
    readonly code?: number | null,
  ) {
    super(message);
    this.name = "GitError";
  }
}

/** There was more to read than we take. */
export class OutputTooLargeError extends GitError {}

export interface GitMirrorOptions {
  /** Where the bare mirrors live, one per repository. */
  root: string;
  /** Transports git may use. Default `https`; tests use `file`. */
  protocols?: string[];
  /** For tests: the git binary. */
  git?: string;
  /**
   * Keeps other processes out of one mirror while `work` changes it, such as
   * other servers on the same shared directory. Within one process, changes
   * of a mirror wait for each other anyway.
   */
  lock?: <T>(dir: string, work: () => Promise<T>) => Promise<T>;
}

const SEGMENT = /^[A-Za-z0-9_][A-Za-z0-9_.-]*$/;
const SHA = /^[0-9a-f]{40}([0-9a-f]{24})?$/;
const BRANCH = /^[A-Za-z0-9_][A-Za-z0-9_./-]*$/;

/** Prefix of the refs that hold run results until they are pushed. */
const RESULTS = "refs/nightmill/results";
/** What a run recorded, such as videos of its tests, kept apart from any branch. */
const RECORDINGS = "refs/nightmill/recordings";

/** Kinds of files a recording may be: shown in a browser as they are, never run. */
export const RECORDING_TYPES: Readonly<Record<string, string>> = {
  webm: "video/webm",
  mp4: "video/mp4",
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  gif: "image/gif",
};

/** Beyond these, recordings are left out: they are for a look, not an archive. */
export const RECORDING_LIMITS = {
  files: 30,
  fileBytes: 100 * 1024 * 1024,
  bytes: 300 * 1024 * 1024,
};

interface RunOptions {
  gitDir?: string;
  remote?: GitRemote;
  protocols?: string[];
  /** More output than this is an `OutputTooLargeError`. */
  maxBytes?: number;
  /** Only GIT_INDEX_FILE and the identity of a commit. */
  env?: Record<string, string>;
}

/** The type of a recording by its name; undefined for any other file. */
export function recordingType(file: string): string | undefined {
  const extension = /\.([A-Za-z0-9]+)$/.exec(file)?.[1]?.toLowerCase();
  return extension === undefined ? undefined : RECORDING_TYPES[extension];
}

/**
 * The control plane's git: a bare mirror of each repository, bundles for
 * runs made from it, and run results checked and pushed from it. Git never
 * reads configuration from the user, the system or a repository, never runs
 * hooks, and gets credentials only through its environment.
 */
export class GitMirror {
  readonly #root: string;
  readonly #protocols: string[];
  readonly #git: string;
  readonly #lock: GitMirrorOptions["lock"];
  /** Syncs of one mirror wait for each other. */
  readonly #syncs = new Map<string, Promise<void>>();

  constructor(options: GitMirrorOptions) {
    this.#root = path.resolve(options.root);
    this.#protocols = options.protocols ?? ["https"];
    this.#git = options.git ?? "git";
    this.#lock = options.lock;
  }

  /** The mirror's directory: `<root>/<host>/<path>.git`. */
  directory(repo: RepoRef): string {
    const segments = [repo.host, ...repo.path.split("/")];
    if (
      segments.length < 3 ||
      !segments.every((segment) => SEGMENT.test(segment) && !segment.endsWith(".git"))
    ) {
      throw new Error(`not a repository: ${repo.host}/${repo.path}`);
    }
    return `${path.join(this.#root, ...segments)}.git`;
  }

  #config(remote?: GitRemote, protocols = this.#protocols): Record<string, string> {
    const entries: [string, string][] = [
      ["core.hooksPath", "/dev/null"],
      ["core.fsmonitor", "false"],
      ["protocol.allow", "never"],
      ...protocols.map((protocol): [string, string] => [`protocol.${protocol}.allow`, "always"]),
      // Credentials must not follow a redirect to another server.
      ["http.followRedirects", "false"],
      ["credential.helper", ""],
      ["transfer.fsckObjects", "true"],
      // Git cleans up after a fetch; not in the background, where it would outlive the command.
      ["maintenance.autoDetach", "false"],
      ["gc.autoDetach", "false"],
      ...Object.entries(remote?.headers ?? {}).map(([name, value]): [string, string] => {
        if (!/^[A-Za-z0-9-]+$/.test(name)) throw new Error(`bad header name: ${name}`);
        return ["http.extraHeader", `${name}: ${value.reveal()}`];
      }),
    ];
    const env: Record<string, string> = { GIT_CONFIG_COUNT: String(entries.length) };
    entries.forEach(([key, value], index) => {
      env[`GIT_CONFIG_KEY_${index}`] = key;
      env[`GIT_CONFIG_VALUE_${index}`] = value;
    });
    return env;
  }

  async #run(args: string[], options: RunOptions = {}): Promise<string> {
    return (await this.#exec(args, options)).toString();
  }

  /** Runs git, and gives its output as it is: also what is no text. */
  async #exec(args: string[], options: RunOptions = {}): Promise<Buffer> {
    const env: Record<string, string> = {
      PATH: process.env.PATH ?? "/usr/bin:/bin",
      HOME: "/nonexistent",
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_TERMINAL_PROMPT: "0",
      GIT_ASKPASS: "/bin/false",
      LC_ALL: "C",
      ...this.#config(options.remote, options.protocols),
      ...(options.gitDir ? { GIT_DIR: options.gitDir } : {}),
      ...options.env,
    };
    for (const name of [
      "HTTPS_PROXY",
      "https_proxy",
      "HTTP_PROXY",
      "http_proxy",
      "NO_PROXY",
      "no_proxy",
    ]) {
      const value = process.env[name];
      if (value !== undefined) env[name] = value;
    }
    return new Promise((resolve, reject) => {
      const child = spawn(this.#git, args, { env, stdio: ["ignore", "pipe", "pipe"] });
      const out: Buffer[] = [];
      const err: Buffer[] = [];
      let size = 0;
      child.stdout.on("data", (chunk: Buffer) => {
        size += chunk.length;
        if (size <= (options.maxBytes ?? Number.POSITIVE_INFINITY)) {
          out.push(chunk);
          return;
        }
        reject(new OutputTooLargeError(`git ${args[0]} printed too much`, ""));
        child.kill();
      });
      child.stderr.on("data", (chunk: Buffer) => err.push(chunk));
      child.on("error", reject);
      child.on("close", (code) => {
        const stderr = Buffer.concat(err).toString().slice(-4000);
        if (code === 0) resolve(Buffer.concat(out));
        else
          reject(
            new GitError(
              `git ${args[0]} failed (exit ${code}): ${stderr.trim().split("\n").at(-1) ?? ""}`,
              stderr,
              code,
            ),
          );
      });
    });
  }

  async #exists(dir: string): Promise<boolean> {
    return stat(dir).then(
      () => true,
      () => false,
    );
  }

  #url(remote: GitRemote): string {
    const url = new URL(remote.url);
    if (url.username || url.password) throw new Error("remote URLs must not contain credentials");
    if (!this.#protocols.includes(url.protocol.replace(/:$/, ""))) {
      throw new Error(`git may not use ${url.protocol}`);
    }
    return remote.url;
  }

  #branch(branch: string): string {
    if (
      !BRANCH.test(branch) ||
      branch.includes("..") ||
      branch.endsWith("/") ||
      branch.endsWith(".lock")
    ) {
      throw new Error(`not a branch name: ${branch}`);
    }
    return branch;
  }

  /** Creates the mirror if needed and fetches all branches from the host. */
  async sync(repo: RepoRef, remote: GitRemote): Promise<void> {
    const dir = this.directory(repo);
    const previous = this.#syncs.get(dir) ?? Promise.resolve();
    const lock = this.#lock;
    const work = () => this.#sync(dir, remote);
    const current = previous.catch(() => {}).then(() => (lock ? lock(dir, work) : work()));
    this.#syncs.set(dir, current);
    try {
      await current;
    } finally {
      if (this.#syncs.get(dir) === current) this.#syncs.delete(dir);
    }
  }

  async #sync(dir: string, remote: GitRemote): Promise<void> {
    if (!(await this.#hasRefs(dir))) {
      // The object format (SHA-1 or SHA-256) is fixed when a repository is
      // created, and an empty host does not show which one it uses. So a
      // mirror without commits is created anew.
      const refs = await this.#run(["ls-remote", "--heads", "--", this.#url(remote)], { remote });
      const format = /^[0-9a-f]{64}\t/.test(refs) ? "sha256" : "sha1";
      await rm(dir, { recursive: true, force: true });
      await mkdir(path.dirname(dir), { recursive: true });
      await this.#run(["init", "--quiet", "--bare", `--object-format=${format}`, dir]);
      if (!refs) return;
    }
    await this.#run(
      [
        "fetch",
        "--quiet",
        "--prune",
        "--no-tags",
        "--",
        this.#url(remote),
        "+refs/heads/*:refs/heads/*",
      ],
      { gitDir: dir, remote },
    );
  }

  /** The tags on the host and the commits they point to. They are not fetched. */
  async tags(remote: GitRemote): Promise<{ name: string; sha: string }[]> {
    const output = await this.#run(["ls-remote", "--tags", "--", this.#url(remote)], { remote });
    const tags = new Map<string, string>();
    for (const line of output.split("\n")) {
      const [sha, ref] = line.split("\t");
      if (sha === undefined || !ref?.startsWith("refs/tags/")) continue;
      // An annotated tag comes twice; `^{}` is its commit, and comes second.
      tags.set(ref.slice("refs/tags/".length).replace(/\^\{\}$/, ""), sha);
    }
    return [...tags].map(([name, sha]) => ({ name, sha }));
  }

  async #hasRefs(dir: string): Promise<boolean> {
    if (!(await this.#exists(dir))) return false;
    return (await this.#run(["for-each-ref", "--count=1"], { gitDir: dir })) !== "";
  }

  /** The commit a branch of the mirror points to, if it exists. */
  async head(repo: RepoRef, branch: string): Promise<string | undefined> {
    const output = await this.#run(
      ["for-each-ref", "--format=%(objectname)", `refs/heads/${this.#branch(branch)}`],
      { gitDir: this.directory(repo) },
    );
    return output.trim() || undefined;
  }

  /**
   * A bundle for a run: `branch` pointing at commit `at`, with its history, and
   * the `tags`, name to commit, that the run needs besides. A tag may point
   * into one of the mirrors of `borrow`: other repositories it brings along.
   * The mirror's own branches are not touched.
   *
   * With `depth`, the history is cut after that many commits of each, as in a
   * shallow clone. A bundle cannot say that by itself, so it carries a ref
   * `refs/nightmill/shallow/<n>` for each commit whose parents are left out:
   * the sandbox lists them in `.git/shallow` before it takes the bundle in. If
   * the commit where a tag and the branch meet would be cut off, a merge needs
   * it, and the whole history goes.
   */
  async bundle(
    repo: RepoRef,
    input: {
      at: string;
      branch: string;
      tags?: Record<string, string>;
      borrow?: RepoRef[];
      depth?: number;
    },
  ): Promise<Buffer> {
    if (!SHA.test(input.at)) throw new Error(`not a commit id: ${input.at}`);
    const branch = this.#branch(input.branch);
    const tags = Object.entries(input.tags ?? {}).map(([name, sha]) => {
      if (!SHA.test(sha)) throw new Error(`not a commit id: ${sha}`);
      // A repository holds commits of one object format only.
      if (sha.length !== input.at.length) {
        throw new Error(
          `${name} uses another object format (SHA-1 or SHA-256) than the repository`,
        );
      }
      return [`refs/tags/${this.#branch(name)}`, sha] as const;
    });
    const mirror = this.directory(repo);
    const scratch = await mkdtemp(path.join(path.dirname(mirror), ".bundle-"));
    try {
      // A throwaway repository that borrows the mirror's objects and holds only the branch.
      const format = input.at.length === 64 ? "sha256" : "sha1";
      await this.#run(["init", "--quiet", "--bare", `--object-format=${format}`, scratch]);
      const borrowed = (input.borrow ?? []).map((other) => this.directory(other));
      await writeFile(
        path.join(scratch, "objects/info/alternates"),
        [mirror, ...borrowed].map((dir) => `${path.join(dir, "objects")}\n`).join(""),
      );
      await this.#run(["update-ref", `refs/heads/${branch}`, input.at], {
        gitDir: scratch,
      });
      for (const [ref, sha] of tags) await this.#run(["update-ref", ref, sha], { gitDir: scratch });
      const file = path.join(scratch, "run.bundle");
      const refs = [`refs/heads/${branch}`, ...tags.map(([ref]) => ref)];
      const shallow =
        input.depth === undefined
          ? undefined
          : await this.#shallow(scratch, format, input.at, tags, input.depth);
      await this.#run(["bundle", "create", "--quiet", file, ...(shallow ?? refs)], {
        gitDir: shallow ? path.join(scratch, "shallow.git") : scratch,
      });
      return await readFile(file);
    } finally {
      await rm(scratch, { recursive: true, force: true });
    }
  }

  /**
   * A shallow copy of `scratch` in `scratch/shallow.git`, `depth` commits of
   * each ref deep, with a ref for each commit at its edge: the refs to bundle.
   * None if nothing is cut off, or if a merge would need what is.
   */
  async #shallow(
    scratch: string,
    format: string,
    at: string,
    tags: (readonly [string, string])[],
    depth: number,
  ): Promise<string[] | undefined> {
    if (!Number.isInteger(depth) || depth < 1) throw new Error(`not a depth: ${depth}`);
    const shallow = path.join(scratch, "shallow.git");
    await this.#run(["init", "--quiet", "--bare", `--object-format=${format}`, shallow]);
    await this.#run(
      [
        "fetch",
        "--quiet",
        "--no-tags",
        `--depth=${depth}`,
        "--",
        `file://${scratch}`,
        "+refs/heads/*:refs/heads/*",
        "+refs/tags/*:refs/tags/*",
      ],
      { gitDir: shallow, protocols: ["file"] },
    );
    const edge = await readFile(path.join(shallow, "shallow"), "utf8").then(
      (text) => text.split("\n").filter((line) => SHA.test(line)),
      () => [],
    );
    if (edge.length === 0) return undefined;
    for (const [, sha] of tags) {
      // Tags of other repositories have no commit in common with the branch.
      const base = await this.#run(["merge-base", at, sha], { gitDir: scratch }).then(
        (out) => out.trim(),
        () => "",
      );
      if (base === "") continue;
      // A merge finds it only if it can walk to it from both, within what is kept.
      for (const tip of [at, sha]) {
        const reached = await this.#run(["merge-base", "--is-ancestor", base, tip], {
          gitDir: shallow,
        }).then(
          () => true,
          () => false,
        );
        if (!reached) return undefined;
      }
    }
    const marks = edge.map((_, index) => `refs/nightmill/shallow/${index}`);
    for (const [index, sha] of edge.entries()) {
      await this.#run(["update-ref", marks[index] as string, sha], { gitDir: shallow });
    }
    const refs = (await this.#run(["for-each-ref", "--format=%(refname)"], { gitDir: shallow }))
      .toString()
      .split("\n")
      .filter(Boolean);
    return refs;
  }

  /**
   * Takes a run's result bundle into the mirror. It comes from a sandbox, so
   * it is checked: exactly the run's branch, objects verified, and a commit
   * that builds on `base`. Returns the result's commit id.
   */
  async importResult(
    repo: RepoRef,
    input: { runId: string; bundle: Buffer; branch: string; base: string },
  ): Promise<string> {
    return (await this.importResults(repo, input)).sha;
  }

  /**
   * As `importResult`, and the work on the project's `others` repositories:
   * a branch `nightmill/write/<name>` in the bundle for each the run
   * changed, with only its new commits, which must build on that
   * repository's `base`. Each goes into the mirror of its own repository.
   * Returns the commit of each, by name.
   */
  async importResults(
    repo: RepoRef,
    input: {
      runId: string;
      bundle: Buffer;
      branch: string;
      base: string;
      others?: readonly { name: string; repo: RepoRef; base: string }[];
    },
  ): Promise<{ sha: string; others: Record<string, string> }> {
    if (!/^[A-Za-z0-9_-]+$/.test(input.runId)) throw new Error(`bad run id: ${input.runId}`);
    if (!SHA.test(input.base)) throw new Error(`not a commit id: ${input.base}`);
    for (const other of input.others ?? []) {
      if (!/^[a-z][a-z0-9]*(-[a-z0-9]+)*$/.test(other.name)) {
        throw new Error(`bad repository name: ${other.name}`);
      }
      if (!SHA.test(other.base)) throw new Error(`not a commit id: ${other.base}`);
    }
    const mirror = this.directory(repo);
    const file = path.join(
      path.dirname(mirror),
      `.result-${randomBytes(8).toString("hex")}.bundle`,
    );
    await writeFile(file, input.bundle, { mode: 0o600 });
    const done: { gitDir: string; ref: string }[] = [];
    let scratch: string | undefined;
    try {
      const heads = (await this.#run(["bundle", "list-heads", file], { gitDir: mirror }))
        .trim()
        .split("\n")
        .filter(Boolean)
        .map((line) => line.split(" ")[1] ?? "");
      const expected = `refs/heads/${this.#branch(input.branch)}`;
      const writes = new Map(
        (input.others ?? []).map((other) => [`refs/heads/nightmill/write/${other.name}`, other]),
      );
      const unknown = heads.filter((head) => head !== expected && !writes.has(head));
      if (heads.filter((head) => head === expected).length !== 1 || unknown.length > 0) {
        throw new Error(`the result must contain only ${expected}, not ${heads.join(", ")}`);
      }
      const changed = heads.flatMap((head) => {
        const other = writes.get(head);
        return other === undefined ? [] : [{ head, ...other }];
      });
      const ref = `${RESULTS}/${input.runId}`;
      let source = file;
      if (changed.length > 0) {
        // Their commits need the other repositories' objects: a throwaway repository borrows them all.
        scratch = await mkdtemp(path.join(path.dirname(mirror), ".import-"));
        const format = input.base.length === 64 ? "sha256" : "sha1";
        await this.#run(["init", "--quiet", "--bare", `--object-format=${format}`, scratch]);
        const borrowed = [mirror, ...changed.map((other) => this.directory(other.repo))];
        await writeFile(
          path.join(scratch, "objects/info/alternates"),
          borrowed.map((dir) => `${path.join(dir, "objects")}\n`).join(""),
        );
        await this.#run(
          ["fetch", "--quiet", "--no-tags", "--", file, "+refs/heads/*:refs/heads/*"],
          {
            gitDir: scratch,
            protocols: ["file"],
          },
        );
        source = scratch;
      }
      const take = async (gitDir: string, head: string, base: string, what: string) => {
        await this.#run(["fetch", "--quiet", "--no-tags", "--", source, `+${head}:${ref}`], {
          gitDir,
          protocols: ["file"], // how git sees a bundle, or a repository on this disk
        });
        done.push({ gitDir, ref });
        const sha = (
          await this.#run(["rev-parse", "--verify", `${ref}^{commit}`], { gitDir })
        ).trim();
        try {
          await this.#run(["merge-base", "--is-ancestor", base, sha], { gitDir });
        } catch {
          throw new Error(`${what} does not build on the commit the run started from`);
        }
        return sha;
      };
      const sha = await take(mirror, expected, input.base, "the result");
      const others: Record<string, string> = {};
      for (const other of changed) {
        others[other.name] = await take(
          this.directory(other.repo),
          other.head,
          other.base,
          `the work on ${other.name}`,
        );
      }
      done.length = 0;
      return { sha, others };
    } finally {
      // Nothing is kept of a result that is refused.
      for (const { gitDir, ref } of done) {
        await this.#run(["update-ref", "-d", ref], { gitDir }).catch(() => {});
      }
      await rm(file, { force: true });
      if (scratch !== undefined) await rm(scratch, { recursive: true, force: true });
    }
  }

  /** Paths of the regular files of a commit; symlinks and submodules are left out. */
  async files(repo: RepoRef, commit: string): Promise<string[]> {
    if (!SHA.test(commit)) throw new Error(`not a commit id: ${commit}`);
    const output = await this.#run(["ls-tree", "-r", "-z", "--full-tree", commit], {
      gitDir: this.directory(repo),
    });
    return output.split("\0").flatMap((entry) => {
      const [info, ...rest] = entry.split("\t");
      return /^100(644|755) blob /.test(info ?? "") ? [rest.join("\t")] : [];
    });
  }

  /** The text of a regular file in a commit, if it exists. */
  async readFile(repo: RepoRef, commit: string, file: string): Promise<string | undefined> {
    if (!(await this.files(repo, commit)).includes(file)) return undefined;
    return this.#run(["cat-file", "blob", `${commit}:${file}`], { gitDir: this.directory(repo) });
  }

  /**
   * A tar archive of a directory as it is in a commit, and the directory's
   * tree id, which is the same as long as nothing in it changes.
   */
  async archive(
    repo: RepoRef,
    commit: string,
    directory: string,
  ): Promise<{ id: string; archive: Buffer }> {
    if (!SHA.test(commit)) throw new Error(`not a commit id: ${commit}`);
    const mirror = this.directory(repo);
    const id = (
      await this.#run(["rev-parse", "--verify", `${commit}:${directory}`], {
        gitDir: mirror,
      })
    ).trim();
    const file = path.join(path.dirname(mirror), `.archive-${randomBytes(8).toString("hex")}.tar`);
    try {
      await this.#run(["archive", "--format=tar", `--output=${file}`, id], { gitDir: mirror });
      return { id, archive: await readFile(file) };
    } finally {
      await rm(file, { force: true });
    }
  }

  /** Whether the commit is here. Work of a deleted branch goes away after a while. */
  async hasCommit(repo: RepoRef, commit: string): Promise<boolean> {
    if (!SHA.test(commit)) throw new Error(`not a commit id: ${commit}`);
    return this.#run(["cat-file", "-e", `${commit}^{commit}`], {
      gitDir: this.directory(repo),
    }).then(
      () => true,
      () => false,
    );
  }

  /** The commit at which two lines of history parted. */
  async mergeBase(repo: RepoRef, one: string, other: string): Promise<string> {
    if (!SHA.test(one) || !SHA.test(other)) throw new Error("not a commit id");
    const gitDir = this.directory(repo);
    return (await this.#run(["merge-base", one, other], { gitDir })).trim();
  }

  /** Whether merging the two commits leaves conflicts. */
  async conflicts(repo: RepoRef, one: string, other: string): Promise<boolean> {
    if (!SHA.test(one) || !SHA.test(other)) throw new Error("not a commit id");
    const gitDir = this.directory(repo);
    try {
      await this.#run(["merge-tree", "--write-tree", "--name-only", "--no-messages", one, other], {
        gitDir,
      });
      return false;
    } catch (error) {
      // 1 is git's answer for conflicts; anything else is an error.
      if (error instanceof GitError && error.code === 1) return true;
      throw error;
    }
  }

  /**
   * Commits reachable from `to` but not from `from` (all of them without it),
   * newest first, at most `max`: each with its parents and message. A message
   * is cut at 64 KiB.
   */
  async commits(
    repo: RepoRef,
    to: string,
    options: { from?: string | undefined; max: number },
  ): Promise<{ sha: string; parents: string[]; message: string }[]> {
    const { from, max } = options;
    if (!SHA.test(to) || (from !== undefined && !SHA.test(from))) {
      throw new Error("not a commit id");
    }
    if (!Number.isInteger(max) || max < 1) throw new Error("max must be a positive integer");
    // NUL never occurs in a commit message git writes; the record ends with a second one.
    const output = await this.#run(
      ["log", `--max-count=${max}`, "--format=%H %P%x00%B%x00", from ? `${from}..${to}` : to, "--"],
      { gitDir: this.directory(repo) },
    );
    const parts = output.split("\0");
    const commits: { sha: string; parents: string[]; message: string }[] = [];
    for (let i = 0; i + 1 < parts.length; i += 2) {
      const [sha, ...parents] = (parts[i] ?? "").trim().split(" ").filter(Boolean);
      if (sha === undefined) continue;
      commits.push({ sha, parents, message: (parts[i + 1] ?? "").slice(0, 65_536) });
    }
    return commits;
  }

  /** Whether `ancestor` is in the history of `commit`. */
  async isAncestor(repo: RepoRef, ancestor: string, commit: string): Promise<boolean> {
    if (!SHA.test(ancestor) || !SHA.test(commit)) throw new Error("not a commit id");
    try {
      await this.#run(["merge-base", "--is-ancestor", ancestor, commit], {
        gitDir: this.directory(repo),
      });
      return true;
    } catch (error) {
      if (error instanceof GitError && error.code === 1) return false;
      throw error;
    }
  }

  /** Files that differ between two commits. */
  async changedPaths(repo: RepoRef, from: string, to: string): Promise<string[]> {
    if (!SHA.test(from) || !SHA.test(to)) throw new Error("not a commit id");
    const output = await this.#run(["diff", "--name-only", "-z", "--no-renames", from, to], {
      gitDir: this.directory(repo),
    });
    return output.split("\0").filter(Boolean);
  }

  /** How much each file differs between two commits. A moved file has where it was in `from`. */
  async changedFiles(
    repo: RepoRef,
    from: string,
    to: string,
  ): Promise<{ path: string; from?: string; added: number; deleted: number; removed?: true }[]> {
    if (!SHA.test(from) || !SHA.test(to)) throw new Error("not a commit id");
    const gitDir = this.directory(repo);
    const diff = (...args: string[]) =>
      this.#run(["diff", "--no-ext-diff", "--find-renames", "-z", ...args, from, to], { gitDir });
    const removed = new Set((await diff("--name-only", "--diff-filter=D")).split("\0"));
    const fields = (await diff("--numstat")).split("\0");
    const files = [];
    for (let i = 0; i < fields.length; i++) {
      const match = /^(\d+|-)\t(\d+|-)\t(.*)$/s.exec(fields[i] ?? "");
      if (match === null) continue;
      // For a moved file the path is empty, and the old and the new one follow.
      const before = match[3] === "" ? fields[++i] : undefined;
      const path = before === undefined ? (match[3] as string) : (fields[++i] ?? "");
      files.push({
        path,
        ...(before === undefined ? {} : { from: before }),
        // Git counts no lines in binary files.
        added: Number(match[1]) || 0,
        deleted: Number(match[2]) || 0,
        ...(removed.has(path) ? { removed: true as const } : {}),
      });
    }
    return files;
  }

  /**
   * The same files in the same order, as `git diff` prints them. Undefined if
   * that is more than `maxBytes`.
   */
  async patch(
    repo: RepoRef,
    from: string,
    to: string,
    maxBytes: number,
  ): Promise<string | undefined> {
    if (!SHA.test(from) || !SHA.test(to)) throw new Error("not a commit id");
    const how = ["--no-ext-diff", "--no-textconv", "--no-color", "--find-renames", "--unified=3"];
    try {
      return await this.#run(["diff", ...how, from, to], {
        gitDir: this.directory(repo),
        maxBytes,
      });
    } catch (error) {
      if (error instanceof OutputTooLargeError) return undefined;
      throw error;
    }
  }

  /**
   * Pushes a commit to a branch on the host. Never forced: if someone else
   * pushed to the branch meanwhile, the host refuses and nothing is lost.
   */
  async push(
    repo: RepoRef,
    remote: GitRemote,
    input: { sha: string; branch: string },
  ): Promise<void> {
    if (!SHA.test(input.sha)) throw new Error(`not a commit id: ${input.sha}`);
    await this.#run(
      [
        "push",
        "--quiet",
        "--no-verify",
        "--",
        this.#url(remote),
        `${input.sha}:refs/heads/${this.#branch(input.branch)}`,
      ],
      { gitDir: this.directory(repo), remote },
    );
  }

  /**
   * A commit on top of `parent` that adds or replaces `files`, made without a
   * working tree. Not on any branch until it is pushed. Returns its id.
   */
  async commitFiles(
    repo: RepoRef,
    input: {
      parent: string;
      files: Record<string, string>;
      message: string;
      author: { name: string; email: string };
    },
  ): Promise<string> {
    if (!SHA.test(input.parent)) throw new Error(`not a commit id: ${input.parent}`);
    const paths = Object.keys(input.files);
    if (paths.length === 0) throw new Error("no files to commit");
    for (const file of paths) {
      const segments = file.split("/");
      if (
        file.startsWith("/") ||
        segments.some((segment) => segment === "" || segment === "." || segment === "..") ||
        segments.some((segment) => segment.toLowerCase() === ".git") ||
        /[\0\n\r\\]/.test(file)
      ) {
        throw new Error(`not a file path in a repository: ${file}`);
      }
    }
    const gitDir = this.directory(repo);
    const temporary = path.join(path.dirname(gitDir), `.commit-${randomBytes(8).toString("hex")}`);
    await mkdir(temporary, { mode: 0o700 });
    const env = { GIT_INDEX_FILE: path.join(temporary, "index") };
    try {
      await this.#run(["read-tree", input.parent], { gitDir, env });
      for (const [index, [file, content]] of Object.entries(input.files).entries()) {
        const source = path.join(temporary, `blob-${index}`);
        await writeFile(source, content, { mode: 0o600 });
        const blob = (await this.#run(["hash-object", "-w", "--", source], { gitDir })).trim();
        await this.#run(["update-index", "--add", "--cacheinfo", `100644,${blob},${file}`], {
          gitDir,
          env,
        });
      }
      const tree = (await this.#run(["write-tree"], { gitDir, env })).trim();
      const { name, email } = input.author;
      const identity = {
        GIT_AUTHOR_NAME: name,
        GIT_AUTHOR_EMAIL: email,
        GIT_COMMITTER_NAME: name,
        GIT_COMMITTER_EMAIL: email,
      };
      return (
        await this.#run(["commit-tree", tree, "-p", input.parent, "-m", input.message], {
          gitDir,
          env: identity,
        })
      ).trim();
    } finally {
      await rm(temporary, { recursive: true, force: true });
    }
  }

  /**
   * Keeps what a command recorded: the commit nightmill made of `folders` at
   * its end, from the run's result bundle, under a ref of its own that no
   * branch and no bundle for a run has. It comes from a sandbox, so it is
   * checked as a result is. Returns the videos and pictures in the folders,
   * within the limits; with none, nothing is kept.
   */
  async importRecordings(
    repo: RepoRef,
    input: { runId: string; bundle: Buffer; branch: string; base: string; folders: string[] },
  ): Promise<{ path: string; bytes: number }[]> {
    if (!/^[A-Za-z0-9_-]+$/.test(input.runId)) throw new Error(`bad run id: ${input.runId}`);
    if (!SHA.test(input.base)) throw new Error(`not a commit id: ${input.base}`);
    const mirror = this.directory(repo);
    const file = path.join(
      path.dirname(mirror),
      `.recordings-${randomBytes(8).toString("hex")}.bundle`,
    );
    const ref = `${RECORDINGS}/${input.runId}`;
    await writeFile(file, input.bundle, { mode: 0o600 });
    let kept = false;
    try {
      const head = `refs/heads/${this.#branch(input.branch)}`;
      const heads = (await this.#run(["bundle", "list-heads", file], { gitDir: mirror }))
        .trim()
        .split("\n")
        .map((line) => line.split(" ")[1] ?? "");
      if (!heads.includes(head)) throw new Error(`the result has no ${head}`);
      await this.#run(["fetch", "--quiet", "--no-tags", "--", file, `+${head}:${ref}`], {
        gitDir: mirror,
        protocols: ["file"],
      });
      const sha = (
        await this.#run(["rev-parse", "--verify", `${ref}^{commit}`], { gitDir: mirror })
      ).trim();
      await this.#run(["merge-base", "--is-ancestor", input.base, sha], { gitDir: mirror }).catch(
        () => {
          throw new Error("the recordings do not build on the commit the run started from");
        },
      );
      const folders = input.folders.map((folder) => folder.replace(/\/+$/, ""));
      const listed = await this.#run(["ls-tree", "-r", "-l", "-z", sha, "--", ...folders], {
        gitDir: mirror,
      });
      const found: { path: string; bytes: number }[] = [];
      let total = 0;
      for (const entry of listed.split("\0")) {
        const [info, ...rest] = entry.split("\t");
        const match = /^100(?:644|755) blob [0-9a-f]+ +(\d+)$/.exec(info ?? "");
        const name = rest.join("\t");
        if (match === null || recordingType(name) === undefined) continue;
        const bytes = Number(match[1]);
        if (bytes > RECORDING_LIMITS.fileBytes || total + bytes > RECORDING_LIMITS.bytes) continue;
        if (found.length >= RECORDING_LIMITS.files) break;
        total += bytes;
        found.push({ path: name, bytes });
      }
      kept = found.length > 0;
      return found;
    } finally {
      if (!kept) await this.#run(["update-ref", "-d", ref], { gitDir: mirror }).catch(() => {});
      await rm(file, { force: true });
    }
  }

  /** A file a run recorded, if it is still kept and is a recording. */
  async recording(repo: RepoRef, runId: string, file: string): Promise<Buffer | undefined> {
    if (!/^[A-Za-z0-9_-]+$/.test(runId)) throw new Error(`bad run id: ${runId}`);
    if (recordingType(file) === undefined || file.split("/").includes("..")) return undefined;
    const gitDir = this.directory(repo);
    const ref = `${RECORDINGS}/${runId}`;
    const sha = (
      await this.#run(["for-each-ref", "--format=%(objectname)", ref], { gitDir })
    ).trim();
    if (sha === "") return undefined;
    return this.#exec(["cat-file", "blob", `${sha}:${file}`], { gitDir }).catch(() => undefined);
  }

  /** Lets go of what a run recorded. */
  async dropRecordings(repo: RepoRef, runId: string): Promise<void> {
    if (!/^[A-Za-z0-9_-]+$/.test(runId)) throw new Error(`bad run id: ${runId}`);
    await this.#run(["update-ref", "-d", `${RECORDINGS}/${runId}`], {
      gitDir: this.directory(repo),
    });
  }

  /** The commit of a run's imported result, if it is still kept. */
  async result(repo: RepoRef, runId: string): Promise<string | undefined> {
    if (!/^[A-Za-z0-9_-]+$/.test(runId)) throw new Error(`bad run id: ${runId}`);
    const output = await this.#run(
      ["for-each-ref", "--format=%(objectname)", `${RESULTS}/${runId}`],
      {
        gitDir: this.directory(repo),
      },
    );
    return output.trim() || undefined;
  }

  /** Removes a run's result once it is pushed or given up. */
  async dropResult(repo: RepoRef, runId: string): Promise<void> {
    if (!/^[A-Za-z0-9_-]+$/.test(runId)) throw new Error(`bad run id: ${runId}`);
    await this.#run(["update-ref", "-d", `${RESULTS}/${runId}`], { gitDir: this.directory(repo) });
  }
}
