import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { type GitRemote, Secret } from "@nightmill/sdk";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { GitMirror } from "./mirror.js";

const env = {
  ...process.env,
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_AUTHOR_NAME: "Test",
  GIT_AUTHOR_EMAIL: "test@example.com",
  GIT_COMMITTER_NAME: "Test",
  GIT_COMMITTER_EMAIL: "test@example.com",
};

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, { cwd, env, encoding: "utf8" }).trim();
}

describe.each(["sha1", "sha256"])("GitMirror, %s repository", (format) => {
  let dir: string;
  let origin: string;
  let remote: GitRemote;
  let mirror: GitMirror;
  let main: string;
  const repo = { host: "github.com", path: "acme/shop" };

  /** Plays the run: unpacks the bundle, commits, bundles the branch. */
  async function run(
    bundle: Buffer,
    branch: string,
    change: (work: string) => Promise<void>,
  ): Promise<Buffer> {
    const work = path.join(dir, `run-${Math.random().toString(36).slice(2)}`);
    const input = `${work}.bundle`;
    await writeFile(input, bundle);
    git(dir, "clone", "--quiet", "--branch", branch, "--", input, work);
    await change(work);
    const output = `${work}-result.bundle`;
    git(work, "bundle", "create", "--quiet", output, `refs/heads/${branch}`);
    return (await import("node:fs/promises")).readFile(output);
  }

  beforeEach(async () => {
    dir = await mkdtemp(path.join(tmpdir(), "nightmill-git-"));
    origin = path.join(dir, "origin.git");
    git(
      dir,
      ...["init", "--quiet", "--bare", "--initial-branch=main"],
      ...[`--object-format=${format}`, origin],
    );
    const seed = path.join(dir, "seed");
    git(dir, "clone", "--quiet", origin, seed);
    await writeFile(path.join(seed, "README.md"), "# Shop\n");
    git(seed, "add", ".");
    git(seed, "commit", "--quiet", "-m", "Initial");
    git(seed, "push", "--quiet", "origin", "HEAD:main");
    main = git(seed, "rev-parse", "HEAD");
    remote = { url: `file://${origin}`, headers: {} };
    mirror = new GitMirror({ root: path.join(dir, "mirrors"), protocols: ["file"] });
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it("follows a repository that was empty at first", async () => {
    const seed = path.join(dir, "seed");
    git(origin, "update-ref", "-d", "refs/heads/main");
    await mirror.sync(repo, remote);
    expect(await mirror.head(repo, "main")).toBeUndefined();
    await mirror.sync(repo, remote);

    git(seed, "push", "--quiet", "origin", "HEAD:main");
    await mirror.sync(repo, remote);
    expect(await mirror.head(repo, "main")).toBe(main);
  });

  it("syncs within the lock it is given, as other servers on the same directory take it", async () => {
    const held: string[] = [];
    let inside = 0;
    let most = 0;
    // Two servers on the same directory, with one lock between them.
    let chain = Promise.resolve();
    const lock = async <T>(lockDir: string, work: () => Promise<T>): Promise<T> => {
      const turn = chain.then(async () => {
        held.push(lockDir);
        inside++;
        most = Math.max(most, inside);
        try {
          return await work();
        } finally {
          inside--;
        }
      });
      chain = turn.then(
        () => undefined,
        () => undefined,
      );
      return turn;
    };
    const root = path.join(dir, "shared");
    const one = new GitMirror({ root, protocols: ["file"], lock });
    const other = new GitMirror({ root, protocols: ["file"], lock });
    await Promise.all([one.sync(repo, remote), other.sync(repo, remote)]);
    expect(held).toEqual([one.directory(repo), one.directory(repo)]);
    expect(most).toBe(1);
    expect(await other.head(repo, "main")).toBe(main);
  });

  it("lists commits with their parents and messages, and says what is an ancestor", async () => {
    const seed = path.join(dir, "seed");
    await writeFile(path.join(seed, "a.txt"), "a\n");
    git(seed, "add", ".");
    git(seed, "commit", "--quiet", "-m", "Add a\n\nWith a body.");
    const added = git(seed, "rev-parse", "HEAD");
    git(seed, "revert", "--no-edit", "HEAD");
    const reverted = git(seed, "rev-parse", "HEAD");
    git(seed, "push", "--quiet", "origin", "HEAD:main");
    await mirror.sync(repo, remote);

    const all = await mirror.commits(repo, reverted, { max: 10 });
    expect(all.map(({ sha }) => sha)).toEqual([reverted, added, main]);
    expect(all[0]?.parents).toEqual([added]);
    expect(all[0]?.message).toContain(`This reverts commit ${added}.`);
    expect(all[1]?.message.trim()).toBe("Add a\n\nWith a body.");
    expect(all[2]?.parents).toEqual([]);
    expect(await mirror.commits(repo, reverted, { from: added, max: 10 })).toHaveLength(1);
    expect(await mirror.commits(repo, reverted, { max: 1 })).toHaveLength(1);
    expect(await mirror.isAncestor(repo, main, reverted)).toBe(true);
    expect(await mirror.isAncestor(repo, reverted, main)).toBe(false);
    await expect(mirror.commits(repo, "HEAD", { max: 1 })).rejects.toThrow("not a commit id");
  });

  it("lists tags with the commits they point to", async () => {
    const seed = path.join(dir, "seed");
    expect(await mirror.tags(remote)).toEqual([]);
    git(seed, "tag", "light");
    git(seed, "tag", "-a", "v1.0.0", "-m", "First");
    git(seed, "push", "--quiet", "origin", "--tags");
    expect(await mirror.tags(remote)).toEqual([
      { name: "light", sha: main },
      { name: "v1.0.0", sha: main },
    ]);
  });

  it("mirrors a repository, runs on a bundle of it and pushes the result", async () => {
    await mirror.sync(repo, remote);
    expect(mirror.directory(repo)).toBe(path.join(dir, "mirrors/github.com/acme/shop.git"));
    expect(await mirror.head(repo, "main")).toBe(main);

    const bundle = await mirror.bundle(repo, { at: main, branch: "nightmill/t-1" });
    // The mirror itself is unchanged.
    expect(await mirror.head(repo, "nightmill/t-1")).toBeUndefined();

    const result = await run(bundle, "nightmill/t-1", async (work) => {
      await writeFile(path.join(work, "a.txt"), "a\n");
      git(work, "add", ".");
      git(work, "commit", "--quiet", "-m", "Add a");
    });
    const sha = await mirror.importResult(repo, {
      runId: "run1",
      bundle: result,
      branch: "nightmill/t-1",
      base: main,
    });
    expect(await mirror.changedPaths(repo, main, sha)).toEqual(["a.txt"]);

    expect(await mirror.result(repo, "run1")).toBe(sha);
    await mirror.push(repo, remote, { sha, branch: "nightmill/t-1" });
    expect(git(dir, "--git-dir", origin, "rev-parse", "refs/heads/nightmill/t-1")).toBe(sha);
    await mirror.dropResult(repo, "run1");
    expect(await mirror.result(repo, "run1")).toBeUndefined();
  });

  it("cuts the history after the depth asked, unless a merge needs more", async () => {
    const seed = path.join(dir, "seed");
    for (const n of [1, 2, 3, 4]) {
      await writeFile(path.join(seed, `f${n}`), `${n}\n`);
      git(seed, "add", ".");
      git(seed, "commit", "--quiet", "-m", `c${n}`);
    }
    git(seed, "push", "--quiet", "origin", "HEAD:main");
    const tip = git(seed, "rev-parse", "HEAD");
    await mirror.sync(repo, remote);
    const marks = async (bundle: Buffer) => {
      const file = path.join(dir, `b-${Math.random().toString(36).slice(2)}.bundle`);
      await writeFile(file, bundle);
      return git(dir, "bundle", "list-heads", file)
        .split("\n")
        .filter((line) => line.includes(" refs/nightmill/shallow/"))
        .map((line) => line.split(" ")[0]);
    };

    const shallow = await mirror.bundle(repo, { at: tip, branch: "nightmill/t-1", depth: 2 });
    expect(await marks(shallow)).toEqual([git(seed, "rev-parse", "HEAD~1")]);
    // The sandbox's side, as `takeInput` does it.
    const work = path.join(dir, "work");
    const input = path.join(dir, "input.bundle");
    await writeFile(input, shallow);
    git(dir, "init", "--quiet", `--object-format=${format}`, work);
    await writeFile(path.join(work, ".git/shallow"), `${(await marks(shallow)).join("\n")}\n`);
    git(work, "fetch", "--quiet", "--update-head-ok", "--", input, "+refs/heads/*:refs/heads/*");
    expect(git(work, "rev-list", "--count", "nightmill/t-1")).toBe("2");
    git(work, "checkout", "--quiet", "nightmill/t-1");
    await writeFile(path.join(work, "a.txt"), "a\n");
    git(work, "add", ".");
    git(work, "commit", "--quiet", "-m", "Add a");
    const result = path.join(dir, "result.bundle");
    git(work, "bundle", "create", "--quiet", result, "refs/heads/nightmill/t-1");
    const sha = await mirror.importResult(repo, {
      runId: "shallow",
      bundle: await readFile(result),
      branch: "nightmill/t-1",
      base: tip,
    });
    expect(await mirror.changedPaths(repo, tip, sha)).toEqual(["a.txt"]);

    // Nothing to cut off: the whole history, without marks.
    expect(await marks(await mirror.bundle(repo, { at: tip, branch: "x", depth: 50 }))).toEqual([]);
    // A tag that meets the branch beyond the depth: a merge needs that commit.
    const merge = { tags: { "nightmill/target": main }, depth: 2 };
    expect(await marks(await mirror.bundle(repo, { at: tip, branch: "x", ...merge }))).toEqual([]);
    const near = { tags: { "nightmill/target": git(seed, "rev-parse", "HEAD~1") }, depth: 3 };
    expect(await marks(await mirror.bundle(repo, { at: tip, branch: "x", ...near }))).toHaveLength(
      1,
    );
  });

  it("keeps the videos and pictures a run recorded, apart from any branch", async () => {
    await mirror.sync(repo, remote);
    const bundle = await mirror.bundle(repo, { at: main, branch: "nightmill/t-1" });
    const result = await run(bundle, "nightmill/t-1", async (work) => {
      await mkdir(path.join(work, "out/deep"), { recursive: true });
      await writeFile(path.join(work, "out/deep/video.webm"), Buffer.from([0, 1, 2, 255]));
      await writeFile(path.join(work, "out/page.html"), "<script>alert(1)</script>");
      await writeFile(path.join(work, "elsewhere.png"), "not in the folder");
      git(work, "add", ".");
      git(work, "commit", "--quiet", "-m", "Recordings");
    });
    const input = { runId: "run1", bundle: result, branch: "nightmill/t-1", base: main };
    expect(await mirror.importRecordings(repo, { ...input, folders: ["out/"] })).toEqual([
      { path: "out/deep/video.webm", bytes: 4 },
    ]);
    expect(await mirror.recording(repo, "run1", "out/deep/video.webm")).toEqual(
      Buffer.from([0, 1, 2, 255]),
    );
    // Only recordings, only from the run's folders' commit; no branch has them.
    expect(await mirror.recording(repo, "run1", "out/page.html")).toBeUndefined();
    expect(await mirror.recording(repo, "run1", "../x.png")).toBeUndefined();
    expect(await mirror.head(repo, "nightmill/t-1")).toBeUndefined();
    await mirror.dropRecordings(repo, "run1");
    expect(await mirror.recording(repo, "run1", "out/deep/video.webm")).toBeUndefined();

    // Nothing recorded: nothing kept. A result of another branch, or another start: refused.
    expect(
      await mirror.importRecordings(repo, { ...input, runId: "run2", folders: ["none"] }),
    ).toEqual([]);
    await expect(
      mirror.importRecordings(repo, { ...input, runId: "run3", branch: "other", folders: ["out"] }),
    ).rejects.toThrow("the result has no refs/heads/other");
    const unrelated = path.join(dir, "unrelated");
    git(
      dir,
      "init",
      "--quiet",
      `--object-format=${format}`,
      "--initial-branch=nightmill/t-1",
      unrelated,
    );
    await mkdir(path.join(unrelated, "out"));
    await writeFile(path.join(unrelated, "out/v.webm"), "v");
    git(unrelated, "add", ".");
    git(unrelated, "commit", "--quiet", "-m", "Elsewhere");
    git(
      unrelated,
      "bundle",
      "create",
      "--quiet",
      path.join(dir, "u.bundle"),
      "refs/heads/nightmill/t-1",
    );
    await expect(
      mirror.importRecordings(repo, {
        ...input,
        runId: "run4",
        bundle: await readFile(path.join(dir, "u.bundle")),
        folders: ["out"],
      }),
    ).rejects.toThrow("do not build on the commit the run started from");
    expect(await mirror.recording(repo, "run4", "out/v.webm")).toBeUndefined();
  });

  it("brings another repository along as a tag, for the run to read", async () => {
    const otherOrigin = path.join(dir, "api.git");
    git(
      dir,
      "init",
      "--quiet",
      "--bare",
      "--initial-branch=main",
      `--object-format=${format}`,
      otherOrigin,
    );
    const seed = path.join(dir, "api-seed");
    git(dir, "clone", "--quiet", otherOrigin, seed);
    await writeFile(path.join(seed, "openapi.yaml"), "openapi: 3.1.0\n");
    git(seed, "add", ".");
    git(seed, "commit", "--quiet", "-m", "API");
    git(seed, "push", "--quiet", "origin", "HEAD:main");
    const api = { host: "github.com", path: "acme/api" };
    await mirror.sync(repo, remote);
    await mirror.sync(api, { url: `file://${otherOrigin}`, headers: {} });
    const apiHead = (await mirror.head(api, "main")) as string;

    const bundle = await mirror.bundle(repo, {
      at: main,
      branch: "nightmill/t-2",
      tags: { "nightmill/repos/api": apiHead },
      borrow: [api],
    });
    await run(bundle, "nightmill/t-2", async (work) => {
      git(work, "fetch", "--quiet", `${work}.bundle`, "+refs/tags/*:refs/tags/*");
      expect(git(work, "show", "nightmill/repos/api:openapi.yaml")).toBe("openapi: 3.1.0");
    });
    await expect(
      mirror.bundle(repo, {
        at: main,
        branch: "nightmill/t-3",
        tags: { "nightmill/repos/api": apiHead },
      }),
    ).rejects.toThrow();
    const otherFormat = format === "sha1" ? "a".repeat(64) : "a".repeat(40);
    await expect(
      mirror.bundle(repo, {
        at: main,
        branch: "nightmill/t-3",
        tags: { x: otherFormat },
        borrow: [api],
      }),
    ).rejects.toThrow("another object format");
  });

  it("takes a run's work on another repository into that repository's mirror", async () => {
    const otherOrigin = path.join(dir, "lib.git");
    git(
      dir,
      "init",
      "--quiet",
      "--bare",
      "--initial-branch=main",
      `--object-format=${format}`,
      otherOrigin,
    );
    const seed = path.join(dir, "lib-seed");
    git(dir, "clone", "--quiet", otherOrigin, seed);
    await writeFile(path.join(seed, "lib.ts"), "export const a = 1;\n");
    git(seed, "add", ".");
    git(seed, "commit", "--quiet", "-m", "Lib");
    git(seed, "push", "--quiet", "origin", "HEAD:main");
    const lib = { host: "github.com", path: "acme/lib" };
    await mirror.sync(repo, remote);
    await mirror.sync(lib, { url: `file://${otherOrigin}`, headers: {} });
    const libHead = (await mirror.head(lib, "main")) as string;
    const bundle = await mirror.bundle(repo, {
      at: main,
      branch: "nightmill/t-4",
      tags: { "nightmill/repos/lib": libHead },
      borrow: [lib],
    });
    // The run changes both, as the collect step bundles it: lib with only its new commits.
    const work = path.join(dir, "run-lib");
    await writeFile(`${work}.bundle`, bundle);
    git(dir, "clone", "--quiet", "--branch", "nightmill/t-4", "--", `${work}.bundle`, work);
    git(work, "fetch", "--quiet", `${work}.bundle`, "+refs/tags/*:refs/tags/*");
    await writeFile(path.join(work, "app.ts"), "import { a } from 'lib';\n");
    git(work, "add", ".");
    git(work, "commit", "--quiet", "-m", "Use lib");
    git(
      work,
      "worktree",
      "add",
      "--quiet",
      "-b",
      "nightmill/write/lib",
      path.join(work, ".git/repos/lib"),
      "nightmill/repos/lib",
    );
    await writeFile(path.join(work, ".git/repos/lib/lib.ts"), "export const a = 2;\n");
    git(path.join(work, ".git/repos/lib"), "commit", "--quiet", "-am", "Change lib");
    const output = `${work}-result.bundle`;
    const refs = [
      "refs/heads/nightmill/t-4",
      "refs/heads/nightmill/write/lib",
      "^refs/tags/nightmill/repos/lib",
    ];
    git(work, "bundle", "create", "--quiet", output, ...refs);
    const result = await readFile(output);
    const others = [{ name: "lib", repo: lib, base: libHead }];

    const imported = await mirror.importResults(repo, {
      runId: "multi1",
      bundle: result,
      branch: "nightmill/t-4",
      base: main,
      others,
    });
    expect(await mirror.changedPaths(repo, main, imported.sha)).toEqual(["app.ts"]);
    const libSha = imported.others.lib as string;
    expect(await mirror.changedPaths(lib, libHead, libSha)).toEqual(["lib.ts"]);
    expect(await mirror.readFile(lib, libSha, "lib.ts")).toBe("export const a = 2;\n");
    expect(await mirror.result(lib, "multi1")).toBe(libSha);
    // The other repository's work stays out of the project's mirror.
    expect(await mirror.hasCommit(repo, libSha)).toBe(false);

    // Not a repository of the project: refused, and nothing is kept.
    await expect(
      mirror.importResults(repo, {
        runId: "multi2",
        bundle: result,
        branch: "nightmill/t-4",
        base: main,
      }),
    ).rejects.toThrow("the result must contain only refs/heads/nightmill/t-4");
    expect(await mirror.result(repo, "multi2")).toBeUndefined();
    // Work that does not build on the repository's head the run had: refused, nothing kept.
    const elsewhere = await mirror.commitFiles(lib, {
      parent: libHead,
      files: { "x.ts": "x" },
      message: "x",
      author: { name: "t", email: "t@t" },
    });
    await expect(
      mirror.importResults(repo, {
        runId: "multi3",
        bundle: result,
        branch: "nightmill/t-4",
        base: main,
        others: [{ name: "lib", repo: lib, base: elsewhere }],
      }),
    ).rejects.toThrow("the work on lib does not build on the commit the run started from");
    expect(await mirror.result(repo, "multi3")).toBeUndefined();
    expect(await mirror.result(lib, "multi3")).toBeUndefined();
  });

  it("commits files without a working tree, and pushes them to a new branch", async () => {
    await mirror.sync(repo, remote);
    const sha = await mirror.commitFiles(repo, {
      parent: main,
      files: { "factory.yaml": "version: 1\n", ".nightmill/story.md": "# Story\n" },
      message: "Add factory.yaml",
      author: { name: "nightmill", email: "nightmill@example.com" },
    });
    expect(await mirror.changedPaths(repo, main, sha)).toEqual([
      ".nightmill/story.md",
      "factory.yaml",
    ]);
    expect(await mirror.readFile(repo, sha, "README.md")).toBe("# Shop\n");
    expect(await mirror.readFile(repo, sha, ".nightmill/story.md")).toBe("# Story\n");
    await mirror.push(repo, remote, { sha, branch: "nightmill/setup" });
    expect(git(dir, "--git-dir", origin, "log", "-1", "--format=%an %s", "nightmill/setup")).toBe(
      "nightmill Add factory.yaml",
    );
    // Nothing on a branch of the mirror, and nothing left behind.
    expect(await mirror.head(repo, "nightmill/setup")).toBeUndefined();
    const left = (await import("node:fs/promises")).readdir(path.dirname(mirror.directory(repo)));
    expect((await left).filter((name) => name.startsWith(".commit-"))).toEqual([]);

    for (const bad of ["/abs", "a/../b", ".git/config", "a//b", "x/.GIT/y", "a\nb"]) {
      await expect(
        mirror.commitFiles(repo, {
          parent: main,
          files: { [bad]: "x" },
          message: "m",
          author: { name: "n", email: "e@example.com" },
        }),
      ).rejects.toThrow(/not a file path/);
    }
  });

  it("finds conflicts, and gives a run the branch to merge as a tag", async () => {
    const seed = path.join(dir, "seed");
    const commit = async (file: string, text: string) => {
      await writeFile(path.join(seed, file), text);
      git(seed, "add", "--all");
      git(seed, "commit", "--quiet", "-m", `Change ${file}`);
      return git(seed, "rev-parse", "HEAD");
    };
    git(seed, "checkout", "--quiet", "-b", "work");
    const work = await commit("README.md", "# Our shop\n");
    git(seed, "push", "--quiet", "origin", "work");
    git(seed, "checkout", "--quiet", "main");
    const other = await commit("other.txt", "x\n");
    git(seed, "push", "--quiet", "origin", "main");
    await mirror.sync(repo, remote);
    expect(await mirror.conflicts(repo, work, other)).toBe(false);

    const target = await commit("README.md", "# The shop\n");
    git(seed, "push", "--quiet", "origin", "main");
    await mirror.sync(repo, remote);
    expect(await mirror.conflicts(repo, work, target)).toBe(true);

    const bundle = await mirror.bundle(repo, {
      at: work,
      branch: "work",
      tags: { "nightmill/target/main": target },
    });
    const result = await run(bundle, "work", async (dir) => {
      git(dir, "remote", "remove", "origin");
      expect(() => git(dir, "merge", "--quiet", "nightmill/target/main")).toThrow();
      await writeFile(path.join(dir, "README.md"), "# The shop, ours\n");
      git(dir, "commit", "--quiet", "--all", "--no-edit");
    });
    const sha = await mirror.importResult(repo, {
      runId: "run1",
      bundle: result,
      branch: "work",
      base: work,
    });
    expect(await mirror.conflicts(repo, sha, target)).toBe(false);
    expect(await mirror.mergeBase(repo, sha, target)).toBe(target);
    // It builds on what was published: no force needed.
    await mirror.push(repo, remote, { sha, branch: "work" });
  });

  it("says how much each file changed, also if it was moved or deleted", async () => {
    const seed = path.join(dir, "seed");
    const commit = (message: string) => {
      git(seed, "add", "--all");
      git(seed, "commit", "--quiet", "-m", message);
      return git(seed, "rev-parse", "HEAD");
    };
    await writeFile(path.join(seed, "old name.txt"), "1\n2\n3\n4\n5\n");
    await writeFile(path.join(seed, "gone.txt"), "1\n2\n");
    const before = commit("Before");
    git(seed, "mv", "old name.txt", "new\tname.txt");
    git(seed, "rm", "--quiet", "gone.txt");
    await writeFile(path.join(seed, "image.bin"), Buffer.from([0, 1, 2, 0]));
    await writeFile(path.join(seed, "added.txt"), "something else\n");
    const after = commit("After");
    git(seed, "push", "--quiet", "origin", "HEAD:refs/heads/moved");
    await mirror.sync(repo, remote);

    const files = await mirror.changedFiles(repo, before, after);
    expect(files.sort((a, b) => a.path.localeCompare(b.path))).toEqual([
      { path: "added.txt", added: 1, deleted: 0 },
      { path: "gone.txt", added: 0, deleted: 2, removed: true },
      { path: "image.bin", added: 0, deleted: 0 },
      { path: "new\tname.txt", from: "old name.txt", added: 0, deleted: 0 },
    ]);

    // The same files in the same order.
    const patch = (await mirror.patch(repo, before, after, 10_000)) ?? "";
    const headers = patch.split("\n").filter((line) => line.startsWith("diff --git "));
    expect(headers).toHaveLength(files.length);
    const inOrder = await mirror.changedFiles(repo, before, after);
    inOrder.forEach((file, index) => {
      expect(headers[index]).toContain(file.path.split("\t")[0]);
    });
    expect(patch).toContain("Binary files /dev/null and b/image.bin differ");
    expect(await mirror.patch(repo, before, after, 100)).toBeUndefined();
  });

  it("archives a directory, with an id that changes only with it", async () => {
    const seed = path.join(dir, "seed");
    const push = async (file: string) => {
      await mkdir(path.dirname(path.join(seed, file)), { recursive: true });
      await writeFile(path.join(seed, file), `${file}\n`);
      git(seed, "add", ".");
      git(seed, "commit", "--quiet", "-m", file);
      git(seed, "push", "--quiet", "origin", "HEAD:main");
      await mirror.sync(repo, remote);
      return (await mirror.head(repo, "main")) as string;
    };
    const first = await mirror.archive(repo, await push("box/tools/Dockerfile"), "box/tools");
    await writeFile(path.join(dir, "a.tar"), first.archive);
    const list = execFileSync("tar", ["-tf", path.join(dir, "a.tar")], { encoding: "utf8" });
    expect(list).toBe("Dockerfile\n");

    expect((await mirror.archive(repo, await push("other.txt"), "box/tools")).id).toBe(first.id);
    const changed = await push("box/tools/note.txt");
    expect((await mirror.archive(repo, changed, "box/tools")).id).not.toBe(first.id);
    await expect(mirror.archive(repo, changed, "nope")).rejects.toThrow(/rev-parse failed/);
  });

  it("takes in results with the default transports, which fetch nothing from files", async () => {
    await mirror.sync(repo, remote);
    const bundle = await mirror.bundle(repo, { at: main, branch: "b" });
    const result = await run(bundle, "b", async (work) => {
      git(work, "commit", "--quiet", "--allow-empty", "-m", "one");
    });
    const production = new GitMirror({ root: path.join(dir, "mirrors") });
    const input = { runId: "run1", bundle: result, branch: "b", base: main };
    expect(await production.importResult(repo, input)).toMatch(/^[0-9a-f]+$/);
    await expect(production.sync(repo, remote)).rejects.toThrow(/may not use file/);
  });

  it("syncs a new mirror from several callers at once", async () => {
    await Promise.all([1, 2, 3].map(() => mirror.sync(repo, remote)));
    expect(await mirror.head(repo, "main")).toBe(main);
  });

  it("reworks a branch: the next run builds on the pushed one, and fast-forwards it", async () => {
    await mirror.sync(repo, remote);
    const first = await run(
      await mirror.bundle(repo, { at: main, branch: "b" }),
      "b",
      async (work) => {
        git(work, "commit", "--quiet", "--allow-empty", "-m", "one");
      },
    );
    const one = await mirror.importResult(repo, {
      runId: "r1",
      bundle: first,
      branch: "b",
      base: main,
    });
    await mirror.push(repo, remote, { sha: one, branch: "b" });

    await mirror.sync(repo, remote);
    const head = (await mirror.head(repo, "b")) as string;
    expect(head).toBe(one);
    const second = await run(
      await mirror.bundle(repo, { at: head, branch: "b" }),
      "b",
      async (work) => {
        git(work, "commit", "--quiet", "--allow-empty", "-m", "two");
      },
    );
    const two = await mirror.importResult(repo, {
      runId: "r2",
      bundle: second,
      branch: "b",
      base: head,
    });
    await mirror.push(repo, remote, { sha: two, branch: "b" });
    expect(git(dir, "--git-dir", origin, "rev-parse", "refs/heads/b")).toBe(two);
  });

  it("never forces a push over commits someone else added", async () => {
    await mirror.sync(repo, remote);
    const result = await run(
      await mirror.bundle(repo, { at: main, branch: "main" }),
      "main",
      async (work) => {
        git(work, "commit", "--quiet", "--allow-empty", "-m", "ours");
      },
    );
    const ours = await mirror.importResult(repo, {
      runId: "r",
      bundle: result,
      branch: "main",
      base: main,
    });
    // Meanwhile a person pushes to main.
    const other = path.join(dir, "other");
    git(dir, "clone", "--quiet", origin, other);
    git(other, "commit", "--quiet", "--allow-empty", "-m", "theirs");
    git(other, "push", "--quiet", "origin", "HEAD:main");
    const theirs = git(other, "rev-parse", "HEAD");

    await expect(mirror.push(repo, remote, { sha: ours, branch: "main" })).rejects.toThrow(
      /push failed/,
    );
    expect(git(dir, "--git-dir", origin, "rev-parse", "refs/heads/main")).toBe(theirs);
  });

  it("refuses a result with other branches in it", async () => {
    await mirror.sync(repo, remote);
    const result = await run(
      await mirror.bundle(repo, { at: main, branch: "b" }),
      "b",
      async (work) => {
        git(work, "branch", "extra");
        const output = path.join(work, "..", "two-heads.bundle");
        git(work, "bundle", "create", "--quiet", output, "refs/heads/b", "refs/heads/extra");
      },
    );
    const twoHeads = await (await import("node:fs/promises")).readFile(
      path.join(dir, "two-heads.bundle"),
    );
    expect(result.length).toBeGreaterThan(0);
    await expect(
      mirror.importResult(repo, { runId: "r", bundle: twoHeads, branch: "b", base: main }),
    ).rejects.toThrow(/only refs\/heads\/b/);
  });

  it("refuses a result that rewrote the history it started from", async () => {
    await mirror.sync(repo, remote);
    const result = await run(
      await mirror.bundle(repo, { at: main, branch: "b" }),
      "b",
      async (work) => {
        git(work, "checkout", "--quiet", "--orphan", "fresh");
        git(work, "commit", "--quiet", "--allow-empty", "-m", "unrelated");
        git(work, "branch", "--quiet", "-M", "b");
      },
    );
    await expect(
      mirror.importResult(repo, { runId: "r", bundle: result, branch: "b", base: main }),
    ).rejects.toThrow(/does not build on/);
    // Nothing of it is kept.
    expect(git(dir, "--git-dir", mirror.directory(repo), "for-each-ref", "refs/nightmill")).toBe(
      "",
    );
  });

  it("refuses garbage instead of a bundle", async () => {
    await mirror.sync(repo, remote);
    await expect(
      mirror.importResult(repo, {
        runId: "r",
        bundle: Buffer.from("not a bundle"),
        branch: "b",
        base: main,
      }),
    ).rejects.toThrow(/git bundle failed/);
  });

  it("uses only the allowed transports, and no credentials in URLs", async () => {
    const strict = new GitMirror({ root: path.join(dir, "strict") });
    await expect(strict.sync(repo, remote)).rejects.toThrow(/may not use file:/);
    await expect(
      mirror.sync(repo, { url: "https://user:pw@example.com/x.git", headers: {} }),
    ).rejects.toThrow(/credentials/);
  });

  it("keeps header credentials out of errors", async () => {
    const token = "ghs_secret_value_42";
    const broken: GitRemote = {
      url: `file://${path.join(dir, "missing.git")}`,
      headers: { Authorization: new Secret(`Basic ${token}`) },
    };
    const error = (await mirror.sync(repo, broken).catch((e: unknown) => e)) as Error & {
      stderr: string;
    };
    expect(error.message).toMatch(/git ls-remote failed/);
    expect(error.message).not.toContain(token);
    expect(error.stderr).not.toContain(token);
  });

  it("refuses repository paths and names that could leave the mirror root", async () => {
    expect(() => mirror.directory({ host: "github.com", path: "../etc" })).toThrow();
    expect(() => mirror.directory({ host: "..", path: "a/b" })).toThrow();
    expect(() => mirror.directory({ host: "github.com", path: "solo" })).toThrow();
    expect(() => mirror.directory({ host: "github.com", path: "a/b.git" })).toThrow();
    await expect(mirror.bundle(repo, { at: main, branch: "../x" })).rejects.toThrow(/branch/);
    await expect(mirror.bundle(repo, { at: "HEAD", branch: "b" })).rejects.toThrow(/commit id/);
  });
});
