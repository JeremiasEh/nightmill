import { execFileSync } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type { GitRemote, Logger } from "@nightmill/sdk";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { SharedLogStorage } from "../factory/run-logs.js";
import { SharedMirror } from "./shared-mirror.js";

const env = {
  ...process.env,
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_AUTHOR_NAME: "Test",
  GIT_AUTHOR_EMAIL: "test@example.com",
  GIT_COMMITTER_NAME: "Test",
  GIT_COMMITTER_EMAIL: "test@example.com",
};
const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", args, { cwd, env, encoding: "utf8" }).trim();
const quiet: Logger = { debug() {}, info() {}, warn() {}, error() {} };

/** Storage in memory, as servers would share it. */
export function memoryStorage(): SharedLogStorage & { objects: Map<string, Buffer> } {
  const objects = new Map<string, Buffer>();
  return {
    objects,
    list: async () => [...objects.keys()],
    put: async (name, source) => {
      objects.set(name, Buffer.concat([...source.open()]));
    },
    get: async (name) => objects.get(name),
    delete: async (name) => {
      objects.delete(name);
    },
  };
}

describe("SharedMirror: servers with git copies of their own", () => {
  let dir: string;
  let remote: GitRemote;
  let main: string;
  const repo = { host: "github.com", path: "acme/shop" };

  beforeEach(async () => {
    dir = await mkdtemp(path.join(tmpdir(), "nightmill-shared-"));
    const origin = path.join(dir, "origin.git");
    git(dir, "init", "--quiet", "--bare", "--initial-branch=main", origin);
    const seed = path.join(dir, "seed");
    git(dir, "clone", "--quiet", origin, seed);
    await writeFile(path.join(seed, "README.md"), "# Shop\n");
    git(seed, "add", ".");
    git(seed, "commit", "--quiet", "-m", "Initial");
    git(seed, "push", "--quiet", "origin", "HEAD:main");
    main = git(seed, "rev-parse", "HEAD");
    remote = { url: `file://${origin}`, headers: {} };
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  const server = (name: string, storage: SharedLogStorage) =>
    new SharedMirror(
      { root: path.join(dir, name), protocols: ["file"] },
      { storage, remote: async () => remote, logger: quiet },
    );

  /** A run's result on `one`: a commit on the ticket's branch. */
  async function result(one: SharedMirror): Promise<Buffer> {
    const work = path.join(dir, "work");
    await writeFile(
      `${work}.bundle`,
      await one.bundle(repo, { at: main, branch: "nightmill/t-1" }),
    );
    git(dir, "clone", "--quiet", "--branch", "nightmill/t-1", "--", `${work}.bundle`, work);
    await writeFile(path.join(work, "a.txt"), "a\n");
    git(work, "add", ".");
    git(work, "commit", "--quiet", "-m", "Add a");
    git(work, "bundle", "create", "--quiet", `${work}-result.bundle`, "refs/heads/nightmill/t-1");
    return readFile(`${work}-result.bundle`);
  }

  it("shows a result of one server on another, which has not even fetched the repository", async () => {
    const storage = memoryStorage();
    const one = server("one", storage);
    await one.sync(repo, remote);
    const sha = await one.importResult(repo, {
      runId: "run1",
      bundle: await result(one),
      branch: "nightmill/t-1",
      base: main,
    });
    expect([...storage.objects.keys()].sort()).toEqual(["result-run1.bundle", "result-run1.json"]);

    const two = server("two", storage);
    expect(await two.changedPaths(repo, main, sha)).toEqual(["a.txt"]);
    expect(await two.result(repo, "run1")).toBe(sha);
    expect(await two.readFile(repo, sha, "a.txt")).toBe("a\n");

    // Pushed and dropped by the other: gone from the storage too.
    await two.dropResult(repo, "run1");
    expect(storage.objects.size).toBe(0);
    const three = server("three", storage);
    await three.sync(repo, remote);
    expect(await three.result(repo, "run1")).toBeUndefined();
    expect(await three.hasCommit(repo, sha)).toBe(false);
  });

  it("keeps no result it cannot share", async () => {
    const storage = memoryStorage();
    storage.put = async () => {
      throw new Error("storage down");
    };
    const one = server("one", storage);
    await one.sync(repo, remote);
    const bundle = await result(one);
    await expect(
      one.importResult(repo, { runId: "run1", bundle, branch: "nightmill/t-1", base: main }),
    ).rejects.toThrow(/shared storage: storage down/);
    expect(await one.result(repo, "run1")).toBeUndefined();
  });
});
