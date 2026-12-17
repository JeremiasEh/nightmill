import { execFileSync } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { runMigrations } from "@nightmill/db";
import { createTestDatabase, databaseUrl, type TestDatabase } from "@nightmill/db/testing";
import { GitMirror } from "@nightmill/git";
import type { ChangeRequestInput, ScmHost } from "@nightmill/sdk";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { InstanceConfig } from "./config.js";
import { type NewProject, ProjectSetup } from "./project-setup.js";
import { SettingsStore } from "./settings.js";

const silent = { debug() {}, info() {}, warn() {}, error() {} };
const env = {
  ...process.env,
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_AUTHOR_NAME: "T",
  GIT_AUTHOR_EMAIL: "t@example.com",
  GIT_COMMITTER_NAME: "T",
  GIT_COMMITTER_EMAIL: "t@example.com",
};
const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", args, { cwd, env, encoding: "utf8" }).trim();

describe.skipIf(!databaseUrl)("adding a project from the web interface", () => {
  let db: TestDatabase;
  let dir: string;
  const opened: ChangeRequestInput[] = [];
  const author = { name: "ada@example.com" };

  /** Two repositories, `acme/shop` and `acme/blog`, the second with a factory.yaml. */
  beforeAll(async () => {
    db = await createTestDatabase();
    await runMigrations(db.pool);
    dir = await mkdtemp(path.join(tmpdir(), "nightmill-setup-"));
    for (const name of ["shop", "blog"]) {
      git(dir, "init", "--quiet", "--bare", "--initial-branch=main", `${name}.git`);
      const seed = path.join(dir, `${name}-seed`);
      git(dir, "clone", "--quiet", path.join(dir, `${name}.git`), seed);
      await writeFile(path.join(seed, "README.md"), `# ${name}\n`);
      if (name === "blog") await writeFile(path.join(seed, "factory.yaml"), "version: 1\n");
      git(seed, "add", ".");
      git(seed, "commit", "--quiet", "-m", "Initial");
      git(seed, "push", "--quiet", "origin", "HEAD:main");
    }
  }, 60_000);

  afterAll(async () => {
    await db?.drop();
    await rm(dir, { recursive: true, force: true });
  });

  beforeEach(async () => {
    opened.length = 0;
    await db.pool.query("delete from settings_versions");
  });

  const host = {
    remote: async (repo: { path: string }) => ({
      url: `file://${path.join(dir, `${repo.path.split("/")[1]}.git`)}`,
      headers: {},
    }),
    defaultBranch: async () => "main",
    findChangeRequest: async () => undefined,
    openChangeRequest: async (_repo: unknown, input: ChangeRequestInput) => {
      opened.push(input);
      return { url: "https://example.com/acme/shop/pull/1", state: "open" };
    },
    listRepositories: async () => [
      { path: "acme/shop", private: true, defaultBranch: "main" },
      { path: "acme/blog", private: false, defaultBranch: "main" },
    ],
  } as unknown as ScmHost;

  function setup(file: Record<string, unknown> = {}) {
    const raw = {
      scm: { local: {} },
      agents: { developer: { plugin: "claude-code" } },
      ...file,
    };
    const settings = new SettingsStore({ pool: db.pool, file: raw, source: "nightmill.yaml" });
    return {
      settings,
      setup: new ProjectSetup({
        config: InstanceConfig.parse(raw),
        settings,
        host: async () => host,
        mirror: new GitMirror({ root: path.join(dir, "mirrors"), protocols: ["file"] }),
        logger: silent,
      }),
    };
  }

  const shop: NewProject = {
    repository: "github.com/acme/shop",
    scm: "local",
    slug: "shop",
    tracker: "git",
    preset: "story",
    autonomy: "low",
    monthUsd: 50,
  };

  it("proposes factory.yaml as a pull request, and stores the project", async () => {
    const { setup: projects, settings } = setup();
    expect(await projects.repositories()).toEqual([
      { scm: "local", repository: "github.com/acme/shop", private: true, project: null },
      { scm: "local", repository: "github.com/acme/blog", private: false, project: null },
    ]);
    const result = await projects.create(shop, author);
    expect(result).toEqual({ slug: "shop", pullRequest: "https://example.com/acme/shop/pull/1" });

    expect(opened).toMatchObject([
      {
        head: "nightmill/setup-shop",
        base: "main",
        title: "Let nightmill work on this repository",
      },
    ]);
    expect(opened[0]?.body).toContain("This repository was added to nightmill as **shop**");
    // Who did it is not published on the code host.
    expect(opened[0]?.body).not.toContain("ada@");
    const message = git(
      dir,
      "--git-dir",
      path.join(dir, "shop.git"),
      "log",
      "-1",
      "--format=%B",
      "nightmill/setup-shop",
    );
    expect(message).not.toContain("ada@");
    const origin = path.join(dir, "shop.git");
    const files = git(
      dir,
      "--git-dir",
      origin,
      "ls-tree",
      "-r",
      "--name-only",
      "nightmill/setup-shop",
    );
    expect(files.split("\n")).toEqual([".nightmill/story.md", "README.md", "factory.yaml"]);
    expect(git(dir, "--git-dir", origin, "show", "nightmill/setup-shop:factory.yaml")).toContain(
      "autoApprove: low",
    );
    // main itself is unchanged.
    expect(git(dir, "--git-dir", origin, "ls-tree", "--name-only", "main")).toBe("README.md");

    expect(await settings.latest()).toMatchObject({
      document: {
        projects: [{ slug: "shop", repository: "github.com/acme/shop", budget: { monthUsd: 50 } }],
      },
      authorName: "ada@example.com",
      comment: "project shop added",
    });
  });

  it("opens no pull request if the repository has a factory.yaml, and uses GitHub issues", async () => {
    const { setup: projects, settings } = setup();
    const result = await projects.create(
      { ...shop, repository: "github.com/acme/blog", slug: "blog", tracker: "git" },
      author,
    );
    expect(result.pullRequest).toBeNull();
    expect(opened).toEqual([]);
    expect((await settings.latest())?.document).toMatchObject({ projects: [{ slug: "blog" }] });
  });

  it("refuses taken names and repositories, unknown repositories, and projects set in the file", async () => {
    const existing = { projects: [{ slug: "shop", repository: "github.com/acme/shop" }] };
    const { setup: projects } = setup(existing);
    expect((await projects.repositories())[0]?.project).toBe("shop");
    await expect(projects.create(shop, author)).rejects.toMatchObject({ code: "conflict" });

    const { setup: fresh } = setup();
    await expect(
      fresh.create({ ...shop, repository: "github.com/acme/secret" }, author),
    ).rejects.toThrow(/cannot reach this repository/);
    await expect(fresh.create({ ...shop, tracker: "github" }, author)).rejects.toThrow(
      /GitHub issues need/,
    );
    // Other files than the first try, whose branch is still there.
    await fresh.create({ ...shop, autonomy: "none" }, author);
    // Read again, as after the restart: the stored project is in the configuration.
    const { settings } = setup();
    const { config } = await settings.load();
    const again = new ProjectSetup({
      config,
      settings,
      host: async () => host,
      mirror: new GitMirror({ root: path.join(dir, "mirrors"), protocols: ["file"] }),
      logger: silent,
    });
    await expect(again.create(shop, author)).rejects.toThrow(/there is a project shop/);
    // The branch of the first try was left: the second got a name of its own.
    expect(opened.map(({ head }) => head)).toEqual([
      expect.stringMatching(/^nightmill\/setup-shop-[0-9a-f]{6}$/),
    ]);
    await expect(again.create({ ...shop, slug: "other" }, author)).rejects.toThrow(
      /works on this repository/,
    );
  });
});
