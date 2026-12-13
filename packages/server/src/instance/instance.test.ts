import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { runMigrations } from "@nightmill/db";
import { createTestDatabase, databaseUrl, type TestDatabase } from "@nightmill/db/testing";
import { GitMirror } from "@nightmill/git";
import { definePlugin, type ScmHost, SDK_VERSION } from "@nightmill/sdk";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { InstanceConfig, readInstanceConfig } from "./config.js";
import { builtinPlugins, ConfiguredProjects } from "./projects.js";

const project = { slug: "shop", repository: "example.com/acme/shop" };

describe("InstanceConfig", () => {
  it("has safe defaults", () => {
    const config = InstanceConfig.parse({});
    expect(config.run).toMatchObject({ isolation: "gvisor", timeoutSeconds: 3600 });
    expect(config.projects).toEqual([]);
  });

  it("refuses typos, duplicates, unknown hosts and unusable networks", () => {
    const refused = (input: unknown) => expect(InstanceConfig.safeParse(input).success).toBe(false);
    refused({ project: [] });
    refused({ projects: [project] });
    refused({ scm: { github: {} }, projects: [project, project] });
    refused({ scm: { github: {} }, projects: [{ ...project, scm: "gitlab" }] });
    refused({ scm: { github: {} }, projects: [{ ...project, repository: "https://x/y/z" }] });
    refused({ networks: { npm: ["https://registry.npmjs.org"] } });
    refused({ approvers: { "role:architect": [] } });
    refused({ run: { timeoutSeconds: 20_000 } });
    const scm = { github: {} };
    refused({ scm, projects: [{ ...project, budget: {} }] });
    refused({ scm, projects: [{ ...project, budget: { monthUsd: 0 } }] });
    refused({ scm, projects: [{ ...project, budget: { weekUsd: 5 } }] });
    expect(InstanceConfig.safeParse({ scm: { github: {} }, projects: [project] }).success).toBe(
      true,
    );
  });

  it("accepts the example of the deployment", async () => {
    const example = path.resolve(
      import.meta.dirname,
      "../../../../deploy/config.example/nightmill.yaml",
    );
    const config = await readInstanceConfig(example);
    expect(Object.keys(config.agents)).toEqual(["developer"]);
  });
});

describe.skipIf(!databaseUrl)("ConfiguredProjects", () => {
  const env = {
    ...process.env,
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_AUTHOR_NAME: "T",
    GIT_AUTHOR_EMAIL: "t@example.com",
    GIT_COMMITTER_NAME: "T",
    GIT_COMMITTER_EMAIL: "t@example.com",
  };
  let dir: string;
  let seed: string;
  let db: TestDatabase;
  const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, env });

  async function commit(files: Record<string, string>) {
    for (const [name, content] of Object.entries(files)) {
      await mkdir(path.dirname(path.join(seed, name)), { recursive: true });
      await writeFile(path.join(seed, name), content);
    }
    git(seed, "add", ".");
    git(seed, "commit", "--quiet", "-m", "x");
    git(seed, "push", "--quiet", "origin", "HEAD:main");
  }

  beforeAll(async () => {
    db = await createTestDatabase();
    await runMigrations(db.pool);
    dir = await mkdtemp(path.join(tmpdir(), "nightmill-instance-"));
    seed = path.join(dir, "seed");
    git(dir, "init", "--quiet", "--bare", "--initial-branch=main", "origin.git");
    git(dir, "clone", "--quiet", path.join(dir, "origin.git"), seed);
  }, 60_000);

  afterAll(async () => {
    await db?.drop();
    await rm(dir, { recursive: true, force: true });
  });

  /** With the repository above as SCM host `local`. */
  function localPlugins() {
    const plugins = builtinPlugins();
    plugins.register(
      definePlugin({
        manifest: { kind: "scm", name: "local", sdkVersion: SDK_VERSION },
        async create() {
          return {
            remote: async () => ({ url: `file://${path.join(dir, "origin.git")}`, headers: {} }),
            defaultBranch: async () => "main",
          } as unknown as ScmHost;
        },
      }),
    );
    return plugins;
  }

  it("reads projects from their default branch, and keeps the last good version", async () => {
    const plugins = localPlugins();
    const errors: unknown[] = [];
    const config = InstanceConfig.parse({
      scm: { local: {} },
      agents: {
        developer: { plugin: "claude-code", with: { image: `sha256:${"a".repeat(64)}` } },
      },
      projects: [project],
    });
    const open = () =>
      new ConfiguredProjects({
        config,
        pool: db.pool,
        mirror: new GitMirror({ root: path.join(dir, "git"), protocols: ["file"] }),
        logger: { debug() {}, info() {}, warn() {}, error: (_, fields) => errors.push(fields) },
        plugins,
      });
    const projects = open();
    await projects.prepare();

    await commit({ "README.md": "# Shop\n" });
    expect(await projects.list()).toEqual([]);
    expect(errors.pop()).toMatchObject({ reason: "factory.yaml does not exist on main" });

    const factory = (agent: string) =>
      `version: 1\nmodels: { default: anthropic/claude-opus-5-5 }\nstages:\n  implement: { agent: ${agent} }\n`;
    await commit({
      "factory.yaml": factory("developer"),
      ".nightmill/tickets/0001-x.md": "---\ntitle: X\n---\n\nDo X.\n",
    });
    const [loaded] = await projects.list();
    expect(errors).toEqual([]);
    expect(await loaded?.tracker.listTickets()).toMatchObject([{ externalId: "0001-x" }]);

    await commit({ "factory.yaml": factory("ghost") });
    expect((await projects.list())[0]?.config.stages[0]).toMatchObject({ agent: "developer" });
    expect(errors.pop()).toMatchObject({
      usingLastGood: true,
      reason: expect.stringContaining("no agent `ghost`"),
    });

    // After a restart the same rows are used.
    const again = open();
    await again.prepare();
    expect(again.slugs()).toEqual(projects.slugs());
  });

  it("makes a digest of other projects, if its settings name them", async () => {
    await commit({
      "factory.yaml":
        "version: 1\nmodels: { default: anthropic/claude-opus-5-5 }\nstages:\n  write: { agent: developer }\n",
    });
    const errors: unknown[] = [];
    const digest = (slug: string, settings: object) => ({
      ...project,
      slug,
      tracker: { plugin: "digest", with: settings },
    });
    const projects = new ConfiguredProjects({
      config: InstanceConfig.parse({
        scm: { local: {} },
        agents: {
          developer: { plugin: "claude-code", with: { image: `sha256:${"a".repeat(64)}` } },
        },
        projects: [
          // Before the project it is about.
          digest("news", { of: ["shop"] }),
          project,
          digest("typo", { of: ["shpo"] }),
          digest("self", { of: ["self"] }),
          digest("early", { of: ["shop"], at: "25:00" }),
        ],
      }),
      pool: db.pool,
      mirror: new GitMirror({ root: path.join(dir, "git-digest"), protocols: ["file"] }),
      logger: { debug() {}, info() {}, warn() {}, error: (_, fields) => errors.push(fields) },
      plugins: localPlugins(),
    });
    await projects.prepare();
    const [news, ...others] = await projects.list();
    expect(others).toHaveLength(1);
    expect(errors).toMatchObject([
      { project: "typo", reason: expect.stringContaining("no project shpo") },
      { project: "self", reason: expect.stringContaining("its own project") },
      { project: "early", reason: expect.stringContaining("at: use a time") },
    ]);
    // Nothing happened before the repository's first commit, today.
    expect(await news?.tracker.listTickets()).toEqual([]);
    const tomorrow = new Date(Date.now() + 24 * 3600 * 1000).toISOString().slice(0, 10);
    expect((await news?.tracker.getTicket(tomorrow))?.body).toContain("## Project shop");
  });
});
