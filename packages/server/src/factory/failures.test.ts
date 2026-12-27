import { execFileSync } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { runMigrations } from "@nightmill/db";
import { createTestDatabase, databaseUrl, type TestDatabase } from "@nightmill/db/testing";
import { GitMirror } from "@nightmill/git";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  type Commit,
  dismissFailure,
  FailureRefused,
  findReverts,
  isTheRequest,
  readFailure,
  reportFailure,
  revertedCommits,
  scanReverts,
} from "./failures.js";
import type { Project } from "./projects.js";

const A = "a".repeat(40);
const B = "b".repeat(40);
const C = "c".repeat(40);
const request = {
  id: "12",
  url: "https://github.com/acme/shop/pull/12",
  sha: A,
  branch: "nightmill/shop-12",
};
const commit = (sha: string, message: string, parents: string[] = []): Commit => ({
  sha,
  parents,
  message,
});

describe("recognising reverts", () => {
  it("reads the commits a revert names, full ids only", () => {
    expect(revertedCommits(`Revert "x"\n\nThis reverts commit ${A}.\n`)).toEqual([A]);
    expect(revertedCommits(`This reverts commit ${"d".repeat(64)}.`)).toEqual(["d".repeat(64)]);
    expect(revertedCommits("This reverts commit abc1234.")).toEqual([]);
    expect(revertedCommits(`This reverts commit ${A}.\nThis reverts commit ${B}.`)).toEqual([A, B]);
  });

  it("knows a change request's work however it was merged", () => {
    // Its last commit, as when it was rebased or fast-forwarded.
    expect(isTheRequest(commit(A, "Add x"), request)).toBe(true);
    // The merge commit that brought it in.
    expect(isTheRequest(commit(B, "Merge", [C, A]), request)).toBe(true);
    // Squashed on GitHub, merged on GitHub, Bitbucket and GitLab.
    for (const message of [
      "Export reports as CSV (#12)",
      "Merge pull request #12 from acme/nightmill/shop-12",
      "Merged in feature (pull request #12)",
      "Export reports\n\nSee merge request acme/shop!12",
      "Merged in nightmill/shop-12",
      "Closes https://github.com/acme/shop/pull/12",
    ]) {
      expect(isTheRequest(commit(B, message, [C]), request), message).toBe(true);
    }
    // Not another request whose number or branch only starts the same.
    for (const message of [
      "Something else (#123)",
      "Merge pull request #120 from acme/x",
      "See merge request acme/shop!121",
      "Merged in nightmill/shop-123",
      "Fix #12 in the docs",
      "Unrelated",
    ]) {
      expect(isTheRequest(commit(B, message, [C]), request), message).toBe(false);
    }
  });

  it("finds each ticket once, in its own repository only", async () => {
    const reverted = new Map([[B, commit(B, "Export reports as CSV (#12)", [C])]]);
    const lookup = async (sha: string) => reverted.get(sha);
    const merged = [
      { ticketId: "t1", orgId: "o", requests: [{ ...request, repository: "" }] },
      { ticketId: "t2", orgId: "o", requests: [{ ...request, repository: "api" }] },
    ];
    const commits = [
      commit("1".repeat(40), `Revert "Export reports as CSV (#12)"\n\nThis reverts commit ${B}.`),
      commit("2".repeat(40), `Revert again\n\nThis reverts commit ${B}.`),
      commit("3".repeat(40), `Revert something unknown\n\nThis reverts commit ${C}.`),
    ];
    expect(await findReverts(commits, "", merged, lookup)).toEqual([
      {
        ticketId: "t1",
        orgId: "o",
        commit: "1".repeat(40),
        subject: 'Revert "Export reports as CSV (#12)"',
      },
    ]);
    expect((await findReverts(commits, "api", merged, lookup)).map((f) => f.ticketId)).toEqual([
      "t2",
    ]);
  });
});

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

describe.skipIf(!databaseUrl)("change failures", () => {
  let db: TestDatabase;
  let dir: string;
  let org: string;
  let user: string;
  let projectId: string;

  beforeAll(async () => {
    db = await createTestDatabase();
    await runMigrations(db.pool);
    dir = await mkdtemp(path.join(tmpdir(), "nightmill-failures-"));
    org = (
      await db.pool.query<{ id: string }>(
        "insert into organizations (slug, name) values ('f', 'F') returning id",
      )
    ).rows[0]?.id as string;
    projectId = (
      await db.pool.query<{ id: string }>(
        "insert into projects (org_id, slug, name) values ($1, 'shop', 'Shop') returning id",
        [org],
      )
    ).rows[0]?.id as string;
    user = (
      await db.pool.query<{ id: string }>(
        "insert into users (email, display_name) values ('ada@example.com', 'Ada') returning id",
      )
    ).rows[0]?.id as string;
  });
  afterAll(async () => {
    await db?.drop();
    if (dir) await rm(dir, { recursive: true, force: true });
  });

  let counter = 0;
  /** A ticket whose change, at `sha`, was merged (or not). */
  async function ticket(change: object | null, merged = true): Promise<string> {
    const externalId = `SHOP-${++counter}`;
    const id = (
      await db.pool.query<{ id: string }>(
        `insert into tickets (org_id, project_id, tracker, external_id, title, status)
         values ($1, $2, 'git', $3, $3, 'done') returning id`,
        [org, projectId, externalId],
      )
    ).rows[0]?.id as string;
    const event = (type: string, payload: object) =>
      db.pool.query(
        `insert into ticket_events (org_id, ticket_id, type, actor_type, payload)
         values ($1, $2, $3, 'system', $4)`,
        [org, id, type, { event: { type, ...payload } }],
      );
    if (change !== null) await event("change.published", { change });
    if (merged) await event("change.merged", {});
    return id;
  }

  it("finds reverts on the default branch, once, and goes on from where it was", async () => {
    const origin = path.join(dir, "origin.git");
    git(dir, "init", "--quiet", "--bare", "--initial-branch=main", origin);
    const work = path.join(dir, "work");
    git(dir, "clone", "--quiet", origin, work);
    await writeFile(path.join(work, "README.md"), "# Shop\n");
    git(work, "add", ".");
    git(work, "commit", "--quiet", "-m", "Initial");
    // Two changes, squashed as GitHub does.
    await writeFile(path.join(work, "a.txt"), "a\n");
    git(work, "add", ".");
    git(work, "commit", "--quiet", "-m", "Add a (#1)");
    await writeFile(path.join(work, "b.txt"), "b\n");
    git(work, "add", ".");
    git(work, "commit", "--quiet", "-m", "Add b (#2)");
    git(work, "push", "--quiet", "origin", "HEAD:main");

    const reverted = await ticket({ id: "1", url: "u1", sha: "1".repeat(40) });
    const kept = await ticket({ id: "2", url: "u2", sha: "2".repeat(40) });
    const project = {
      id: projectId,
      orgId: org,
      slug: "shop",
      repo: { host: "example.com", path: "acme/shop" },
      scm: {
        remote: async () => ({ url: `file://${origin}`, headers: {} }),
        defaultBranch: async () => "main",
      },
    } as unknown as Project;
    const mirror = new GitMirror({ root: path.join(dir, "mirrors"), protocols: ["file"] });

    // Nothing reverted yet.
    expect(await scanReverts(db.pool, mirror, project)).toEqual([]);
    git(work, "revert", "--no-edit", "HEAD~1");
    git(work, "push", "--quiet", "origin", "HEAD:main");
    const found = await scanReverts(db.pool, mirror, project);
    expect(found.map(({ ticketId }) => ticketId)).toEqual([reverted]);
    expect(await readFailure(db.pool, reverted)).toMatchObject({
      source: "revert",
      commit: git(work, "rev-parse", "HEAD"),
      repository: null,
      reason: expect.stringMatching(/^Reverted on main by [0-9a-f]{12}: Revert "Add a \(#1\)"$/),
      reportedBy: null,
      dismissed: null,
    });
    expect(await readFailure(db.pool, kept)).toBeNull();
    // Looked at already: not again.
    expect(await scanReverts(db.pool, mirror, project)).toEqual([]);
    // Dismissed, it stays so; another revert of it is not recorded again.
    await dismissFailure(db.pool, reverted, user);
    git(work, "revert", "--no-edit", "HEAD");
    git(work, "revert", "--no-edit", "HEAD");
    git(work, "push", "--quiet", "origin", "HEAD:main");
    expect(await scanReverts(db.pool, mirror, project)).toEqual([]);
    expect((await readFailure(db.pool, reverted))?.dismissed).toMatchObject({ by: "Ada" });
  });

  it("takes a person's report of a merged change, once, and a dismissal by an administrator", async () => {
    const merged = await ticket({ id: "7", url: "u7", sha: "7".repeat(40) });
    const open = await ticket({ id: "8", url: "u8", sha: "8".repeat(40) }, false);
    const report = (ticketId: string) =>
      reportFailure(db.pool, { ticketId, userId: user, reason: "Checkout broke" });
    await expect(report(open)).rejects.toThrow(FailureRefused);
    await report(merged);
    await expect(report(merged)).rejects.toThrow("recorded for it already");
    expect(await readFailure(db.pool, merged)).toMatchObject({
      source: "person",
      reason: "Checkout broke",
      reportedBy: "Ada",
      commit: null,
      dismissed: null,
    });
    await dismissFailure(db.pool, merged, user);
    await expect(dismissFailure(db.pool, merged, user)).rejects.toThrow("no failure");
    // Reported again after a dismissal, it counts again.
    await report(merged);
    expect((await readFailure(db.pool, merged))?.dismissed).toBeNull();
  });
});
