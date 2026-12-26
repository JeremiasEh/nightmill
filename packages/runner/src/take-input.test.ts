import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { takeInput } from "./take-input.js";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const env = { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" };

function sandbox() {
  const dir = mkdtempSync(path.join(tmpdir(), "nightmill-input-"));
  dirs.push(dir);
  const git = (cwd: string, ...args: string[]) =>
    execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], {
      cwd,
      env,
      encoding: "utf8",
    }).trim();
  const source = path.join(dir, "source");
  git(dir, "init", "--quiet", "--initial-branch=main", source);
  for (const n of [1, 2, 3, 4, 5]) {
    writeFileSync(path.join(source, `f${n}`), `${n}\n`);
    git(source, "add", ".");
    git(source, "commit", "--quiet", "-m", `c${n}`);
  }
  git(source, "tag", "nightmill/base", "HEAD~1");
  /** Runs the prepare lines as the sandbox does, with `/transfer` and the repository in `dir`. */
  const prepare = (bundle: string, branch: string) => {
    const transfer = path.join(dir, "transfer");
    execFileSync("mkdir", ["-p", transfer]);
    execFileSync("cp", [bundle, path.join(transfer, "input.bundle")]);
    const script = takeInput(path.join(dir, "repo")).replaceAll("/transfer/", `${transfer}/`);
    execFileSync("/bin/sh", ["-c", `set -eu\n${script}`, "prepare", branch], { env });
    return path.join(dir, "repo");
  };
  return { dir, git, source, prepare };
}

describe("taking the input bundle in", () => {
  it("clones a bundle with the whole history", () => {
    const { dir, git, source, prepare } = sandbox();
    const bundle = path.join(dir, "full.bundle");
    git(
      source,
      "bundle",
      "create",
      "--quiet",
      bundle,
      "refs/heads/main",
      "refs/tags/nightmill/base",
    );
    const repo = prepare(bundle, "main");
    expect(git(repo, "rev-list", "--count", "main")).toBe("5");
    expect(git(repo, "remote")).toBe("");
    expect(git(repo, "status", "--porcelain")).toBe("");
    expect(git(repo, "rev-parse", "nightmill/base")).toBe(git(source, "rev-parse", "HEAD~1"));
  });

  it("sets up a shallow workspace from the marks of a shallow bundle", () => {
    const { dir, git, source, prepare } = sandbox();
    // What GitMirror.bundle makes with depth 2: two commits of main and of the tag on c4, so c5 to c3, a mark on c3.
    const shallow = path.join(dir, "shallow.git");
    git(dir, "init", "--quiet", "--bare", shallow);
    git(
      shallow,
      ...["fetch", "--quiet", "--no-tags", "--depth=2", `file://${source}`],
      ...["+refs/heads/*:refs/heads/*", "+refs/tags/*:refs/tags/*"],
    );
    const edge = readFileSync(path.join(shallow, "shallow"), "utf8").trim().split("\n");
    for (const [n, sha] of edge.entries())
      git(shallow, "update-ref", `refs/nightmill/shallow/${n}`, sha);
    const bundle = path.join(dir, "shallow.bundle");
    git(
      shallow,
      ...["bundle", "create", "--quiet", bundle, "refs/heads/main", "refs/tags/nightmill/base"],
      ...edge.map((_, n) => `refs/nightmill/shallow/${n}`),
    );

    const repo = prepare(bundle, "main");
    expect(git(repo, "rev-parse", "--is-shallow-repository")).toBe("true");
    expect(git(repo, "log", "--format=%s", "main")).toBe("c5\nc4\nc3");
    expect(git(repo, "rev-parse", "--abbrev-ref", "HEAD")).toBe("main");
    expect(git(repo, "status", "--porcelain")).toBe("");
    expect(git(repo, "for-each-ref", "--format=%(refname)")).toBe(
      "refs/heads/main\nrefs/tags/nightmill/base",
    );
    expect(readFileSync(path.join(repo, "f1"), "utf8")).toBe("1\n");
    // The agent works on as usual, and its commits go back.
    writeFileSync(path.join(repo, "f6"), "6\n");
    git(repo, "add", ".");
    git(repo, "commit", "--quiet", "-m", "c6");
    const result = path.join(dir, "result.bundle");
    git(repo, "bundle", "create", "--quiet", result, "refs/heads/main");
    git(source, "fetch", "--quiet", result, "+refs/heads/main:refs/heads/result");
    expect(git(source, "log", "--format=%s", "-1", "result")).toBe("c6");
  });
});
