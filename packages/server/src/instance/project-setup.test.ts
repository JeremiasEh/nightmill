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
import { type NewProject, ProjectChange, ProjectSetup } from "./project-setup.js";
import { SettingsStore } from "./settings.js";

const silent = { debug() {}, info() {}, warn() {}, error() {} };
const APP_FACTORY = `version: 1
models: { default: anthropic/claude-sonnet-5-5 }
stages:
  build: { agent: developer, gate: auto } # the code
`;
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
    for (const name of ["shop", "blog", "app"]) {
      git(dir, "init", "--quiet", "--bare", "--initial-branch=main", `${name}.git`);
      const seed = path.join(dir, `${name}-seed`);
      git(dir, "clone", "--quiet", path.join(dir, `${name}.git`), seed);
      await writeFile(path.join(seed, "README.md"), `# ${name}\n`);
      if (name === "blog") await writeFile(path.join(seed, "factory.yaml"), "version: 1\n");
      if (name === "app") await writeFile(path.join(seed, "factory.yaml"), APP_FACTORY);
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
      settings: { fromFile: true },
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

  it("proposes a change of factory.yaml as a pull request, checked as nightmill reads it", async () => {
    const { setup: projects } = setup({
      projects: [{ slug: "app", repository: "github.com/acme/app" }],
    });
    const result = await projects.proposeFactory(
      "app",
      { stages: { build: { gate: "review" } }, risk: { autoApprove: "low" } },
      author,
    );
    expect(result).toEqual({
      pullRequest: "https://example.com/acme/shop/pull/1",
      changes: ["build: gate review", "approves by itself up to: low"],
    });
    expect(opened).toMatchObject([
      { head: "nightmill/factory-app", base: "main", title: "Change how nightmill works here" },
    ]);
    expect(opened[0]?.body).toContain("ada@example.com proposes in nightmill");
    const proposed = git(path.join(dir, "app.git"), "show", "nightmill/factory-app:factory.yaml");
    expect(proposed).toContain("build: { agent: developer, gate: review } # the code");
    expect(proposed).toContain("autoApprove: low");
    // The default branch is as it was, until someone merges.
    expect(git(path.join(dir, "app.git"), "show", "main:factory.yaml")).toBe(APP_FACTORY.trim());

    // A second proposal gets a branch of its own.
    await projects.proposeFactory("app", { risk: { autoMerge: true } }, author);
    expect(opened[1]?.head).toMatch(/^nightmill\/factory-app-[0-9a-f]{6}$/);

    await expect(
      projects.proposeFactory("app", { stages: { build: { gate: "manual" } } }, author),
    ).rejects.toThrow(/manual.*no agent/);
    await expect(
      projects.proposeFactory("app", { stages: { build: { gate: "auto" } } }, author),
    ).rejects.toThrow("nothing would change");
    const { setup: other } = setup({
      projects: [{ slug: "shop", repository: "github.com/acme/shop" }],
    });
    await expect(other.proposeFactory("shop", { risk: {} }, author)).rejects.toThrow(
      "factory.yaml is not on main yet: merge its pull request first",
    );
  });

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
    expect(files.split("\n")).toEqual(["README.md", "factory.yaml"]);
    const factory = git(dir, "--git-dir", origin, "show", "nightmill/setup-shop:factory.yaml");
    expect(factory).toContain("autoApprove: low");
    expect(factory).toContain("default: nightmill://story");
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

  it("takes Jira or Linear as the tracker, with their settings checked as the plugin does", async () => {
    const { setup: projects, settings } = setup();
    const jira = {
      url: "https://acme.atlassian.net",
      project: "SHOP",
      email: "bot@acme.com",
      doneTransition: "",
    };
    await expect(
      projects.create({ ...shop, tracker: "jira", trackerWith: { ...jira, email: "" } }, author),
    ).rejects.toThrow(/email: Jira Cloud needs `email`/);
    await expect(
      projects.create(
        { ...shop, tracker: "jira", trackerWith: { ...jira, url: "http://jira" } },
        author,
      ),
    ).rejects.toThrow(/^url: /);
    await expect(
      projects.create({ ...shop, tracker: "github", trackerWith: undefined }, author),
    ).rejects.toThrow(/GitHub issues need/);
    await expect(projects.create({ ...shop, tracker: "issues" }, author)).rejects.toThrow(
      /only repositories on GitHub or GitLab/,
    );
    await projects.create({ ...shop, tracker: "jira", trackerWith: jira }, author);
    // Stored as given: empty fields left out, no defaults filled in.
    expect((await settings.latest())?.document).toMatchObject({
      projects: [
        {
          slug: "shop",
          tracker: {
            plugin: "jira",
            with: { url: "https://acme.atlassian.net", project: "SHOP", email: "bot@acme.com" },
          },
        },
      ],
    });
    expect(opened[0]?.body).toContain("issues of the Jira project SHOP with the label `nightmill`");

    const { setup: other } = setup();
    await other.create(
      {
        ...shop,
        repository: "github.com/acme/blog",
        slug: "blog",
        tracker: "linear",
        trackerWith: { team: "ENG", label: "agent" },
      },
      author,
    );
    expect((await settings.latest())?.document).toMatchObject({
      projects: [
        { slug: "shop" },
        { slug: "blog", tracker: { plugin: "linear", with: { team: "ENG", label: "agent" } } },
      ],
    });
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

describe.skipIf(!databaseUrl)("changing a project from the web interface", () => {
  let db: TestDatabase;
  const author = { name: "ada@example.com" };
  const raw = {
    scm: { github: { appId: "1" } },
    agents: { developer: { plugin: "claude-code" } },
    settings: { fromFile: true },
  };
  const shop = {
    slug: "shop",
    repository: "github.com/acme/shop",
    tracker: { plugin: "github", with: { label: "bot" } },
    budget: { monthUsd: 50 },
  };

  beforeAll(async () => {
    db = await createTestDatabase();
    await runMigrations(db.pool);
  }, 60_000);

  afterAll(async () => {
    await db?.drop();
  });

  async function setup(file: Record<string, unknown> = raw) {
    const settings = new SettingsStore({ pool: db.pool, file, source: "nightmill.yaml" });
    await db.pool.query("delete from settings_versions");
    if (!("projects" in file)) {
      await settings.write({ base: 0, document: { projects: [shop] }, author });
    }
    const { config } = await settings.load();
    const projects = new ProjectSetup({
      config,
      settings,
      host: async () => ({}) as ScmHost,
      mirror: {} as GitMirror,
      logger: silent,
      pipeline: async () => {
        throw new Error("factory.yaml does not exist on main");
      },
    });
    return { settings, projects };
  }

  it("shows what nightmill keeps of each project, and why it cannot read its pipeline", async () => {
    const { projects } = await setup();
    expect(await projects.overview()).toEqual({
      changeable: true,
      source: "store",
      projects: [
        {
          slug: "shop",
          name: null,
          repository: "github.com/acme/shop",
          url: "https://github.com/acme/shop",
          scm: "github",
          repositories: [],
          tracker: { plugin: "github", settings: true, issues: "github", with: null },
          factory: "factory.yaml",
          budget: { monthUsd: 50, alerts: [80, 100] },
          roles: {},
          pipeline: null,
          problem: "factory.yaml does not exist on main",
        },
      ],
    });
  });

  it("changes name, tickets, budget and roles, and keeps the rest", async () => {
    const { projects, settings } = await setup();
    await projects.update(
      "shop",
      { name: "The shop", budget: { dayUsd: 5 }, roles: { developer: ["group:shop"], admin: [] } },
      author,
    );
    const stored = async () =>
      ((await settings.latest())?.document.projects as unknown[] | undefined)?.[0];
    expect(await stored()).toEqual({
      ...shop,
      name: "The shop",
      budget: { dayUsd: 5 },
      roles: { developer: ["group:shop"] },
    });
    // The same tracker keeps its settings; another one starts without them.
    await projects.update("shop", { tracker: "issues" }, author);
    expect(await stored()).toMatchObject({ tracker: { plugin: "github", with: { label: "bot" } } });
    expect((await settings.history())[0]?.comment).toBe("project shop changed");
  });

  it("sets where the pipeline is in the repository, and back to factory.yaml", async () => {
    const { projects, settings } = await setup();
    const stored = async () =>
      ((await settings.latest())?.document.projects as unknown[] | undefined)?.[0];
    await projects.update("shop", { factory: "ci/factory.yaml" }, author);
    expect(await stored()).toMatchObject({ factory: "ci/factory.yaml" });
    await projects.update("shop", { factory: null }, author);
    expect(await stored()).not.toHaveProperty("factory");
    for (const wrong of ["/etc/passwd", "../other/factory.yaml", "ci/../../x.yaml"]) {
      expect(ProjectChange.safeParse({ factory: wrong }).success).toBe(false);
    }
    expect(ProjectChange.safeParse({ factory: "pipelines/..yaml" }).success).toBe(true);
  });

  it("moves a project to Jira or Linear, changes their settings, and shows them", async () => {
    const { projects, settings } = await setup();
    const stored = async () =>
      ((await settings.latest())?.document.projects as unknown[] | undefined)?.[0];
    await expect(projects.update("shop", { tracker: "jira" }, author)).rejects.toThrow(
      /url: .*project: /,
    );
    await expect(projects.update("shop", { trackerWith: { team: "ENG" } }, author)).rejects.toThrow(
      "say which tracker the settings are for",
    );
    const jira = { url: "https://jira.acme.com", api: "data-center", project: "SHOP" };
    await projects.update("shop", { tracker: "jira", trackerWith: jira }, author);
    expect(await stored()).toMatchObject({ tracker: { plugin: "jira", with: jira } });
    // Its settings stay when only something else changes, or the same tracker is chosen.
    await projects.update("shop", { tracker: "jira", name: "Shop" }, author);
    expect(await stored()).toMatchObject({ tracker: { plugin: "jira", with: jira } });
    await projects.update(
      "shop",
      { tracker: "jira", trackerWith: { ...jira, label: "agent" } },
      author,
    );
    expect(await stored()).toMatchObject({
      tracker: { plugin: "jira", with: { ...jira, label: "agent" } },
    });
    await projects.update("shop", { tracker: "linear", trackerWith: { team: "ENG" } }, author);
    expect(await stored()).toMatchObject({ tracker: { plugin: "linear", with: { team: "ENG" } } });
    await projects.update("shop", { tracker: "git" }, author);
    expect(await stored()).not.toHaveProperty("tracker");

    // The web interface gets the settings of Jira and Linear, to change them;
    // a status nightmill leaves alone (`false`) as the text the form sends back.
    const kept = { ...jira, progressTransition: false, doneTransition: false };
    await projects.update("shop", { tracker: "jira", trackerWith: kept }, author);
    expect(await stored()).toMatchObject({ tracker: { plugin: "jira", with: kept } });
    const { projects: shown } = await setup({
      ...raw,
      projects: [{ ...shop, tracker: { plugin: "jira", with: kept } }],
    });
    expect((await shown.overview()).projects[0]?.tracker).toEqual({
      plugin: "jira",
      settings: true,
      issues: "github",
      with: { ...jira, progressTransition: "false", doneTransition: "false" },
    });
  });

  it("sets the other repositories its agents read, checked like the file", async () => {
    const { projects, settings } = await setup();
    const stored = async () =>
      ((await settings.latest())?.document.projects as Record<string, unknown>[] | undefined)?.[0];
    await projects.update(
      "shop",
      {
        repositories: {
          api: { repository: "github.com/acme/orders-api", scm: "github" },
          design: { repository: "github.com/acme/design" },
        },
      },
      author,
    );
    // The project's own code host is not written out.
    expect((await stored())?.repositories).toEqual({
      api: { repository: "github.com/acme/orders-api" },
      design: { repository: "github.com/acme/design" },
    });
    await expect(
      projects.update(
        "shop",
        { repositories: { self: { repository: "github.com/acme/shop" } } },
        author,
      ),
    ).rejects.toThrow(/is the project's already/);
    await expect(
      projects.update(
        "shop",
        { repositories: { api: { repository: "github.com/acme/api", scm: "nowhere" } } },
        author,
      ),
    ).rejects.toThrow(/name one of the hosts under `scm`/);
    await projects.update("shop", { repositories: {} }, author);
    expect(await stored()).not.toHaveProperty("repositories");
  });

  it("goes back to the defaults when emptied", async () => {
    const { projects, settings } = await setup();
    await projects.update("shop", { tracker: "git", budget: null, name: "" }, author);
    expect(((await settings.latest())?.document.projects as unknown[] | undefined)?.[0]).toEqual({
      slug: "shop",
      repository: "github.com/acme/shop",
    });
  });

  it("refuses what it cannot change", async () => {
    const { projects } = await setup();
    await expect(projects.update("blog", { name: "x" }, author)).rejects.toThrow(
      "there is no project blog",
    );
    await expect(
      projects.update("shop", { roles: { ghost: ["everyone"] } }, author),
    ).rejects.toThrow(/ghost/);
    const inFile = await setup({ ...raw, projects: [shop] });
    expect((await inFile.projects.overview()).changeable).toBe(false);
    await expect(inFile.projects.update("shop", { name: "x" }, author)).rejects.toThrow(
      "nightmill.yaml sets the projects: change it there",
    );
    await expect(inFile.projects.remove("shop", author)).rejects.toThrow(
      "nightmill.yaml sets the projects: change it there",
    );
  });

  it("removes a project, also from its project groups", async () => {
    const { projects, settings } = await setup();
    const blog = { slug: "blog", repository: "github.com/acme/blog" };
    const latest = await settings.latest();
    await settings.write({
      base: latest?.version ?? 0,
      document: {
        projects: [shop, blog],
        policies: { groups: { web: { projects: ["shop", "blog"] } } },
      },
      author,
    });
    await projects.remove("shop", author);
    const document = (await settings.latest())?.document ?? {};
    expect(document.projects).toEqual([blog]);
    expect(document.policies).toEqual({ groups: { web: { projects: ["blog"] } } });
    expect((await settings.history())[0]?.comment).toBe("project shop removed");
    await expect(projects.remove("shop", author)).rejects.toThrow("there is no project shop");
  });
});
