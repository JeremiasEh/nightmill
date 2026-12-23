import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { RESULT_REFS } from "./result-refs.js";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function repo() {
  const dir = mkdtempSync(path.join(tmpdir(), "nightmill-refs-"));
  dirs.push(dir);
  const git = (...args: string[]) =>
    execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], {
      cwd: dir,
      encoding: "utf8",
    }).trim();
  git("init", "--quiet", "--initial-branch=main");
  return { dir, git };
}

function commit(at: ReturnType<typeof repo>, file: string, text: string) {
  writeFileSync(path.join(at.dir, file), text);
  at.git("add", ".");
  at.git("commit", "--quiet", "-m", file);
  return at.git("rev-parse", "HEAD");
}

/** The refs the collect step bundles, in a working copy. */
function collect(dir: string) {
  return execFileSync(
    "/bin/sh",
    ["-e", "-c", `G=git\n${RESULT_REFS}\nprintf '%s' "$refs"`, "collect", "nightmill/t-1"],
    { cwd: dir, encoding: "utf8" },
  ).split(" ");
}

describe("the refs of a run's result", () => {
  it("are the run's branch, and each other repository's branch the agent moved", () => {
    const work = repo();
    commit(work, "a.txt", "a");
    work.git("checkout", "--quiet", "-b", "nightmill/t-1");
    // Two other repositories, as tags of their own histories.
    for (const name of ["api", "lib"]) {
      const other = repo();
      const head = commit(other, `${name}.txt`, name);
      work.git("fetch", "--quiet", other.dir, `main:refs/tags/nightmill/repos/${name}`);
      expect(work.git("rev-parse", `nightmill/repos/${name}`)).toBe(head);
    }
    expect(collect(work.dir)).toEqual(["refs/heads/nightmill/t-1"]);

    // The agent changes api; it made a branch for lib but left it as it was.
    work.git(
      "worktree",
      "add",
      "--quiet",
      "-b",
      "nightmill/write/api",
      path.join(work.dir, ".git/repos/api"),
      "nightmill/repos/api",
    );
    work.git("branch", "nightmill/write/lib", "nightmill/repos/lib");
    const api = { dir: path.join(work.dir, ".git/repos/api"), git: work.git };
    writeFileSync(path.join(api.dir, "api.txt"), "changed");
    execFileSync(
      "git",
      ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "--quiet", "-am", "api"],
      {
        cwd: api.dir,
      },
    );
    // A branch without a repository of that name is not taken.
    work.git("branch", "nightmill/write/ghost", "nightmill/t-1");
    const refs = collect(work.dir);
    expect(refs).toEqual([
      "refs/heads/nightmill/t-1",
      "refs/heads/nightmill/write/api",
      "^refs/tags/nightmill/repos/api",
    ]);

    // The bundle holds the run's branch with its history, and only api's new commit.
    const file = path.join(work.dir, "..", `${path.basename(work.dir)}.bundle`);
    dirs.push(file);
    work.git("bundle", "create", "--quiet", file, ...refs);
    const heads = work.git("bundle", "list-heads", file);
    expect(heads).toContain("refs/heads/nightmill/t-1");
    expect(heads).toContain("refs/heads/nightmill/write/api");
    expect(work.git("bundle", "verify", "--quiet", file)).toBe("");
    const listed = execFileSync("git", ["bundle", "verify", file], {
      cwd: work.dir,
      encoding: "utf8",
    });
    expect(listed).toMatch(/requires this ref|requires 1 ref/);
  });
});
