import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { parseFactoryYaml } from "@nightmill/core";
import { runMigrations } from "@nightmill/db";
import { createTestDatabase, databaseUrl, type TestDatabase } from "@nightmill/db/testing";
import { GitMirror } from "@nightmill/git";
import { definePlugin, type ScmHost, SDK_VERSION } from "@nightmill/sdk";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  costRulesFor,
  InstanceConfig,
  modelsFor,
  policiesFor,
  readInstanceConfig,
  runRulesFor,
  sharedBudgetsFor,
} from "./config.js";
import { openPool, withAdvisoryLock } from "./instance.js";
import { joinServers, NotSharedError } from "./presence.js";
import { builtinPlugins, ConfiguredProjects, factoryOptions, trackerHost } from "./projects.js";

const project = { slug: "shop", repository: "example.com/acme/shop" };

describe("InstanceConfig", () => {
  it("has safe defaults", () => {
    const config = InstanceConfig.parse({});
    expect(config.run).toMatchObject({ isolation: "gvisor", timeoutSeconds: 3600 });
    expect(config.projects).toEqual([]);
  });

  it("gives only roles there are, and changes no built-in one", () => {
    const scm = { github: {} };
    const issues = (input: unknown) => {
      const result = InstanceConfig.safeParse(input);
      return result.success ? [] : result.error.issues.map(({ path }) => path.join("."));
    };
    const own = { project: { slug: "shop", repository: "example.com/acme/shop" } };
    expect(
      issues({ scm, projects: [{ ...own.project, roles: { "product-owner": ["everyone"] } }] }),
    ).toEqual([]);
    expect(issues({ scm, projects: [{ ...own.project, roles: { qa: ["everyone"] } }] })).toEqual([
      "projects.0.roles.qa",
    ]);
    const qa = { title: "QA", access: "reviewer", gates: ["verification"] };
    expect(
      issues({ scm, roles: { qa }, projects: [{ ...own.project, roles: { qa: ["everyone"] } }] }),
    ).toEqual([]);
    // With its own roles, the defaults are gone.
    expect(
      issues({
        scm,
        roles: { qa },
        projects: [{ ...own.project, roles: { developer: ["everyone"] } }],
      }),
    ).toEqual(["projects.0.roles.developer"]);
    expect(issues({ roles: { admin: qa } })).toEqual(["roles"]);
    expect(issues({ roles: { qa: { ...qa, gates: ["merge"] } } })).toEqual(["roles.qa.gates.0"]);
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
    refused({ risk: { autoApprove: "high" } });
    refused({ risk: { assess: { model: "small" } } });
    refused({ risk: { assess: { agent: "ghost" } } });
    expect(InstanceConfig.safeParse({ risk: { assess: { model: "a/b" } } }).success).toBe(true);
    refused({ run: { timeoutSeconds: 20_000 } });
    const scm = { github: {} };
    refused({ scm, projects: [{ ...project, budget: {} }] });
    refused({ scm, projects: [{ ...project, budget: { monthUsd: 0 } }] });
    refused({ scm, projects: [{ ...project, budget: { weekUsd: 5 } }] });
    expect(InstanceConfig.safeParse({ scm: { github: {} }, projects: [project] }).success).toBe(
      true,
    );
  });

  it("gives each project what all get, and what its project groups give", () => {
    const config = InstanceConfig.parse({
      scm: { github: {} },
      projects: [project, { slug: "blog", repository: "example.com/acme/blog" }],
      policies: {
        principles: { security: { text: "s", required: true } },
        mcp: ["docs"],
        minimum: {
          autoApprove: "low",
          suites: { secrets: { command: "gitleaks detect" } },
          networks: ["npm", "pypi"],
        },
        groups: {
          regulated: {
            projects: ["shop"],
            principles: { pci: { text: "p", required: true } },
            mcp: ["vault"],
            minimum: {
              gate: "review",
              autoMerge: false,
              suites: { licences: { command: "license-check", network: ["npm"] } },
              networks: ["npm"],
            },
          },
          strict: {
            projects: ["shop"],
            minimum: { autoApprove: "none", stages: ["security-review"], fixedAgents: true },
          },
        },
      },
    });
    const shop = policiesFor(config.policies, "shop");
    expect(shop.groups).toEqual(["regulated", "strict"]);
    expect(Object.keys(shop.principles)).toEqual(["security", "pci"]);
    expect(shop.mcp).toEqual(["docs", "vault"]);
    // Checks add up; of the network lists, only what all allow.
    expect(shop.minimum).toEqual({
      gate: "review",
      autoApprove: "none",
      autoMerge: false,
      stages: ["security-review"],
      library: [],
      suites: {
        secrets: { command: "gitleaks detect", network: [] },
        licences: { command: "license-check", network: ["npm"] },
      },
      networks: ["npm"],
      // A group's lock holds for its projects.
      fixedAgents: true,
    });
    const blog = policiesFor(config.policies, "blog");
    expect(blog).toMatchObject({ groups: [], mcp: ["docs"] });
    expect(blog.minimum).toEqual({
      gate: "auto",
      autoApprove: "low",
      autoMerge: true,
      stages: [],
      library: [],
      suites: { secrets: { command: "gitleaks detect", network: [] } },
      networks: ["npm", "pypi"],
      fixedAgents: false,
    });
  });

  it("gives each project the company's models, its groups' and its own", () => {
    const config = InstanceConfig.parse({
      scm: { github: {} },
      projects: [
        project,
        { slug: "blog", repository: "example.com/acme/blog" },
        {
          slug: "lab",
          repository: "example.com/acme/lab",
          models: {
            aliases: { default: "ollama/qwen3" },
            allowed: ["ollama/*"],
            fallbacks: { "ollama/qwen3": ["ollama/qwen3-small"] },
          },
        },
      ],
      policies: {
        models: {
          aliases: { default: "openai/gpt-a", fast: "openai/gpt-mini" },
          allowed: ["openai/*", "anthropic/*"],
          fallbacks: { "openai/gpt-a": ["azure/gpt-a"], "ollama/qwen3": ["openai/gpt-a"] },
        },
        groups: {
          web: {
            projects: ["shop"],
            models: {
              aliases: { fast: "anthropic/claude-haiku-5-5" },
              allowed: ["anthropic/*"],
              fallbacks: { "openai/gpt-a": ["anthropic/claude-opus-5-5"] },
            },
          },
          cheap: { projects: ["shop"], models: { allowed: ["anthropic/claude-haiku-*"] } },
        },
      },
    });
    expect(modelsFor(config, "blog")).toEqual({
      aliases: { default: "openai/gpt-a", fast: "openai/gpt-mini" },
      allowed: [["openai/*", "anthropic/*"]],
      fallbacks: { "openai/gpt-a": ["azure/gpt-a"], "ollama/qwen3": ["openai/gpt-a"] },
    });
    // The groups replace the company's list, and each of them limits.
    expect(modelsFor(config, "shop")).toEqual({
      aliases: { default: "openai/gpt-a", fast: "anthropic/claude-haiku-5-5" },
      allowed: [["anthropic/claude-haiku-*"], ["anthropic/*"]],
      fallbacks: {
        "openai/gpt-a": ["anthropic/claude-opus-5-5"],
        "ollama/qwen3": ["openai/gpt-a"],
      },
    });
    // A project's own list replaces all others.
    expect(modelsFor(config, "lab")).toEqual({
      aliases: { default: "ollama/qwen3", fast: "openai/gpt-mini" },
      allowed: [["ollama/*"]],
      fallbacks: { "openai/gpt-a": ["azure/gpt-a"], "ollama/qwen3": ["ollama/qwen3-small"] },
    });
    expect(() =>
      InstanceConfig.parse({ policies: { models: { allowed: ["openai/gpt-*-mini"] } } }),
    ).toThrow(/only at the end/);
  });

  it("gives each project its limits of runs at once and its priority", () => {
    const config = InstanceConfig.parse({
      scm: { github: {} },
      projects: [
        project,
        { slug: "blog", repository: "example.com/acme/blog" },
        { slug: "lab", repository: "example.com/acme/lab", runs: { max: 5, priority: "low" } },
      ],
      policies: {
        runs: { max: 2 },
        groups: {
          web: { projects: ["shop", "blog"], runs: { max: 3, priority: "normal" } },
          urgent: { projects: ["shop"], runs: { priority: "high" } },
        },
      },
    });
    expect(runRulesFor(config, "shop")).toEqual({
      limits: [
        { scope: "shop", max: 2, projects: ["shop"] },
        { scope: "group web", max: 3, projects: ["shop", "blog"] },
      ],
      // The highest of its groups'.
      priority: "high",
    });
    expect(runRulesFor(config, "lab")).toEqual({
      limits: [{ scope: "lab", max: 5, projects: ["lab"] }],
      priority: "low",
    });
    expect(runRulesFor(InstanceConfig.parse({ scm: { github: {} } }), "x")).toEqual({
      limits: [],
      priority: "normal",
    });
    expect(() => InstanceConfig.parse({ policies: { runs: { max: 0 } } })).toThrow();
  });

  it("reads a factory.yaml with the models of the company's agents", () => {
    const config = InstanceConfig.parse({
      scm: { github: {} },
      projects: [project],
      agents: {
        developer: { plugin: "claude-code", model: "anthropic/claude-opus-5-5", maxRuns: 2 },
        reviewer: { plugin: "claude-code", model: "fast" },
        local: { plugin: "opencode" },
      },
      policies: { models: { aliases: { fast: "anthropic/claude-haiku-5-5" } } },
    });
    expect(factoryOptions(config, "shop").agentModels).toEqual({
      developer: "anthropic/claude-opus-5-5",
      reviewer: "fast",
    });
  });

  it("gives a project the library of stages: the company's, and its groups' before them", () => {
    const review = { kind: "review", prompt: "repo://review.md" };
    const config = InstanceConfig.parse({
      scm: { github: {} },
      projects: [project, { slug: "blog", repository: "example.com/acme/blog" }],
      policies: {
        stages: { "pci-review": review, docs: { kind: "notify", to: ["team"] } },
        groups: {
          web: { projects: ["shop"], stages: { "pci-review": { ...review, rounds: 2 } } },
        },
      },
    });
    expect(factoryOptions(config, "shop").stages).toEqual({
      "pci-review": { ...review, rounds: 2 },
      "pci-review@1": { ...review, rounds: 2 },
      docs: { kind: "notify", to: ["team"] },
      "docs@1": { kind: "notify", to: ["team"] },
    });
    expect(factoryOptions(config, "blog").stages?.["pci-review"]).toEqual(review);
    const parsed = parseFactoryYaml(
      "version: 1\nmodels: { default: a/b }\nstages:\n  build: { agent: developer }\n  pci: { uses: org://pci-review }\n",
      factoryOptions(config, "shop"),
    );
    expect(parsed.ok && parsed.config.stages[1]).toMatchObject({
      kind: "review",
      rounds: 2,
      from: "org://pci-review",
    });
    expect(() =>
      InstanceConfig.parse({ policies: { stages: { bad: { kind: "review", colour: "red" } } } }),
    ).toThrow(/colour/);
  });

  it("gives a project each version of a library stage, from the scope the stage is from", () => {
    const review = { kind: "review", prompt: "repo://review.md" };
    const config = InstanceConfig.parse({
      scm: { github: {} },
      projects: [project],
      policies: {
        stages: { pci: { ...review, rounds: 3 } },
        stageVersions: {
          pci: [
            { version: 1, stage: review },
            { version: 4, stage: { ...review, rounds: 2 } },
          ],
        },
        groups: { web: { projects: ["shop"], stages: { docs: { kind: "notify", to: ["team"] } } } },
      },
    });
    const { stages } = factoryOptions(config, "shop");
    expect(stages?.["pci@1"]).toEqual(review);
    expect(stages?.["pci@4"]).toEqual({ ...review, rounds: 2 });
    expect(stages?.["pci@5"]).toEqual({ ...review, rounds: 3 });
    expect(stages?.["pci@2"]).toBeUndefined();
    expect(() =>
      InstanceConfig.parse({
        policies: {
          stageVersions: {
            pci: [
              { version: 2, stage: review },
              { version: 1, stage: review },
            ],
          },
        },
      }),
    ).toThrow(/versions count up/);
  });

  it("requires the library's stages of the company and the project's groups, unless let off", () => {
    const config = InstanceConfig.parse({
      scm: { github: {} },
      projects: [project],
      policies: {
        stages: { pci: { kind: "review", prompt: "repo://pci.md" } },
        minimum: { library: ["pci"] },
        groups: { web: { projects: ["shop"], minimum: { library: ["a11y"] } } },
        exceptions: [
          {
            project: "shop",
            rule: "stage:a11y",
            reason: "no user interface",
            owner: "ada",
            expires: new Date(Date.now() + 86_400_000).toISOString().slice(0, 10),
          },
        ],
      },
    });
    expect(factoryOptions(config, "shop").minimum.library).toEqual(["pci"]);
  });

  it("gives a project its flow policy: its groups' before the company's, the strictest of them", () => {
    const config = InstanceConfig.parse({
      scm: { github: {} },
      projects: [project, { slug: "blog", repository: "example.com/acme/blog" }],
      policies: {
        flowPolicy: { mode: "choose", offer: ["nightmill://quick"] },
        groups: {
          a: { projects: ["shop"], flowPolicy: { mode: "open" } },
          b: { projects: ["shop"], flowPolicy: { mode: "enforced", flow: "org://standard" } },
        },
        exceptions: [
          {
            project: "blog",
            rule: "flow",
            reason: "migrating",
            owner: "ada",
            expires: new Date(Date.now() + 86_400_000).toISOString().slice(0, 10),
          },
        ],
      },
    });
    expect(factoryOptions(config, "shop").flowPolicy).toEqual({
      mode: "enforced",
      flow: "org://standard",
      rules: [],
    });
    // Let off it.
    expect(factoryOptions(config, "blog").flowPolicy).toBeUndefined();
    const other = InstanceConfig.parse({
      scm: { github: {} },
      projects: [project],
      policies: { flowPolicy: { mode: "choose", offer: ["nightmill://quick"] } },
    });
    expect(factoryOptions(other, "shop").flowPolicy).toEqual({
      mode: "choose",
      offer: ["nightmill://quick"],
    });
  });

  it("gives a project the organization's published flows, not their drafts", () => {
    const build = { build: { agent: "developer" } };
    const config = InstanceConfig.parse({
      scm: { github: {} },
      projects: [project],
      policies: {
        flows: {
          standard: {
            versions: [{ version: 1, stages: build, author: "a@example.com" }],
            draft: { stages: { other: { agent: "developer" } } },
          },
        },
      },
    });
    expect(factoryOptions(config, "shop").flows).toEqual({
      standard: { versions: [{ version: 1, stages: build, edges: undefined }] },
    });
    expect(() =>
      InstanceConfig.parse({
        policies: { flows: { bad: { versions: [{ version: 1, stages: { a: { colour: 1 } } }] } } },
      }),
    ).toThrow(/colour/);
    expect(() =>
      InstanceConfig.parse({
        policies: {
          flows: {
            twice: {
              versions: [
                { version: 1, stages: build },
                { version: 1, stages: build },
              ],
            },
          },
        },
      }),
    ).toThrow(/own number/);
  });

  it("gives each project the budgets above it: its groups', and that of all projects", () => {
    const config = InstanceConfig.parse({
      scm: { github: {} },
      projects: [project, { slug: "blog", repository: "example.com/acme/blog" }],
      policies: {
        budget: { monthUsd: 1000 },
        groups: {
          web: { projects: ["shop"], budget: { dayUsd: 20, alerts: [90] } },
          docs: { projects: ["blog"] },
        },
      },
    });
    expect(sharedBudgetsFor(config, "shop")).toEqual([
      { scope: "all projects", budget: { monthUsd: 1000, alerts: [80, 100] }, projects: null },
      { scope: "group web", budget: { dayUsd: 20, alerts: [90] }, projects: ["shop"] },
    ]);
    expect(sharedBudgetsFor(config, "blog").map(({ scope }) => scope)).toEqual(["all projects"]);
    expect(() => InstanceConfig.parse({ policies: { budget: { alerts: [80] } } })).toThrow(
      /set `dayUsd`, `monthUsd` or both/,
    );
  });

  it("takes cost rules from the project, the strictest group, the policies, then the defaults", () => {
    const parse = (policies: object, costs?: object) =>
      InstanceConfig.parse({
        scm: { github: {} },
        projects: [{ ...project, ...(costs && { costs }) }],
        policies,
      });
    expect(costRulesFor(parse({}), "shop")).toEqual({ ticketMicroUsd: 50_000_000, unusual: 3 });
    expect(costRulesFor(parse({ costs: { ticketUsd: 20, unusual: null } }), "shop")).toEqual({
      ticketMicroUsd: 20_000_000,
      unusual: null,
    });
    const groups = {
      costs: { ticketUsd: 20 },
      groups: {
        a: { projects: ["shop"], costs: { ticketUsd: 80, unusual: 5 } },
        b: { projects: ["shop"], costs: { ticketUsd: 30, unusual: null } },
      },
    };
    // Of the groups, the strictest limit; a group's `null` turns off only where no other group sets one.
    expect(costRulesFor(parse(groups), "shop")).toEqual({ ticketMicroUsd: 30_000_000, unusual: 5 });
    expect(costRulesFor(parse(groups, { ticketUsd: null }), "shop")).toEqual({
      ticketMicroUsd: null,
      unusual: 5,
    });
    expect(costRulesFor(parse(groups, { ticketUsd: 200.5 }), "shop").ticketMicroUsd).toBe(
      200_500_000,
    );
    expect(() => parse({ costs: { unusual: 1 } })).toThrow();
    expect(() => parse({ costs: { ticketUsd: 0 } })).toThrow();
  });

  it("refuses names used twice in the policies, and groups of unknown projects", () => {
    const result = InstanceConfig.safeParse({
      scm: { github: {} },
      projects: [project],
      policies: {
        principles: { security: { text: "s" } },
        groups: {
          a: { projects: ["shop", "ghost"], principles: { security: { text: "t" } } },
        },
      },
    });
    expect(
      result.error?.issues.map(({ path, message }) => `${path.join(".")}: ${message}`),
    ).toEqual([
      "policies.groups.a.principles.security: is a name in the policies already: use another",
      "policies.groups.a.projects.1: there is no project `ghost`",
    ]);
  });

  it("lets a project off the rules its exceptions name, until their last day", () => {
    const config = InstanceConfig.parse({
      scm: { github: {} },
      projects: [project],
      policies: {
        principles: {
          security: { text: "s", required: true },
          style: { text: "t", required: true },
        },
        minimum: {
          gate: "review",
          stages: ["security-review", "docs-review"],
          suites: { sast: { command: "scan" } },
          networks: ["none"],
        },
        exceptions: [
          {
            project: "shop",
            rule: "principle:security",
            reason: "legacy",
            owner: "ops@example.com",
            expires: "2027-01-31",
          },
          {
            project: "shop",
            rule: "stage:security-review",
            reason: "r",
            owner: "o",
            expires: "2027-01-31",
          },
          { project: "shop", rule: "check:sast", reason: "r", owner: "o", expires: "2027-01-31" },
          {
            project: "shop",
            rule: "network:registry",
            reason: "r",
            owner: "o",
            expires: "2027-01-31",
          },
          { project: "shop", rule: "gate", reason: "r", owner: "o", expires: "2026-12-01" },
        ],
      },
    });
    const now = new Date("2027-01-31T23:59:00Z");
    const shop = policiesFor(config.policies, "shop", now);
    expect(shop.principles.security?.required).toBe(false);
    expect(shop.principles.style?.required).toBe(true);
    expect(shop.minimum).toMatchObject({
      // That one ended: the gate counts again.
      gate: "review",
      stages: ["docs-review"],
      suites: {},
      networks: ["none", "registry"],
    });
    expect(shop.exceptions.map(({ rule }) => rule)).toHaveLength(4);
    // The day after, all count again.
    const later = policiesFor(config.policies, "shop", new Date("2027-02-01T00:00:00Z"));
    expect(later.principles.security?.required).toBe(true);
    expect(later.minimum.stages).toEqual(["security-review", "docs-review"]);
    expect(later.exceptions).toEqual([]);

    const result = InstanceConfig.safeParse({
      scm: { github: {} },
      projects: [project],
      policies: {
        exceptions: [
          { project: "shop", rule: "everything", reason: "r", owner: "o", expires: "2027-01-31" },
        ],
      },
    });
    expect(
      result.error?.issues.map(({ path, message }) => `${path.join(".")}: ${message}`),
    ).toEqual([
      "policies.exceptions.0.rule: use principle:<name>, skill:<name>, stage:<name>, check:<name>, network:<profile>, gate, autoApprove, autoMerge or flow",
    ]);
    const twice = InstanceConfig.safeParse({
      scm: { github: {} },
      projects: [project],
      policies: {
        exceptions: [
          { project: "ghost", rule: "gate", reason: "r", owner: "o", expires: "2027-01-31" },
          { project: "shop", rule: "gate", reason: "r", owner: "o", expires: "2027-01-31" },
          { project: "shop", rule: "gate", reason: "r", owner: "o", expires: "2027-02-28" },
        ],
      },
    });
    expect(twice.error?.issues.map(({ path, message }) => `${path.join(".")}: ${message}`)).toEqual(
      [
        "policies.exceptions.0.project: there is no project `ghost`",
        "policies.exceptions.2: is there twice",
      ],
    );
  });

  it("checks a project's other repositories", () => {
    const result = InstanceConfig.safeParse({
      scm: { github: {} },
      projects: [
        {
          ...project,
          repositories: {
            api: { repository: "example.com/acme/api" },
            again: { repository: "example.com/acme/shop" },
            elsewhere: { repository: "example.com/acme/docs", scm: "gitlab" },
          },
        },
      ],
    });
    expect(
      result.error?.issues.map(({ path, message }) => `${path.join(".")}: ${message}`),
    ).toEqual([
      "projects.0.repositories.again.repository: is the project's already",
      "projects.0.repositories.elsewhere.scm: name one of the hosts under `scm`",
    ]);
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

  it("reads projects from their default branch, and keeps the last good version", async () => {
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
    const errors: unknown[] = [];
    const config = InstanceConfig.parse({
      scm: { local: {} },
      agents: {
        developer: { plugin: "claude-code", with: { image: `sha256:${"a".repeat(64)}` } },
      },
      risk: { autoApprove: "medium" },
      projects: [{ ...project, repositories: { api: { repository: "example.com/acme/api" } } }],
      policies: {
        mcp: ["docs"],
        groups: { careful: { projects: ["shop"], minimum: { autoApprove: "low" } } },
        principles: { security: { text: "Never log secrets.", required: true } },
        skills: { notes: { description: "For release notes.", text: "Group by feature." } },
      },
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
    // Stage packs are read with the code host of the projects on their host, or the one named.
    await expect(projects.scmFor("example.com/acme/stages", undefined)).resolves.toBeDefined();
    await expect(projects.scmFor("other.example/acme/stages", undefined)).rejects.toThrow(
      "no project is on other.example: say with `scm` which SCM host reads other.example/acme/stages",
    );
    await expect(projects.scmFor("other.example/acme/stages", "local")).resolves.toBeDefined();
    await expect(projects.scmFor("other.example/acme/stages", "gitlab")).rejects.toThrow(
      "there is no SCM host gitlab under scm",
    );
    await projects.prepare();

    await commit({ "README.md": "# Shop\n" });
    expect(await projects.list()).toEqual([]);
    expect(errors.pop()).toMatchObject({ reason: "factory.yaml does not exist on main" });

    const factory = (agent: string) =>
      `version: 1\nmodels: { default: anthropic/claude-opus-5-5 }\nskills: [org://notes]\nstages:\n  implement: { agent: ${agent}, mcp: [docs] }\n`;
    await commit({
      "factory.yaml": factory("developer"),
      ".nightmill/tickets/0001-x.md": "---\ntitle: X\n---\n\nDo X.\n",
    });
    const [loaded] = await projects.list();
    expect(errors).toEqual([]);
    // The company's `medium`, within the minimum gates.
    expect(loaded?.config.risk?.autoApprove).toBe("low");
    expect(loaded?.config.limited).toEqual([
      "risk: approves up to `low` risk by itself, not `medium`",
    ]);
    expect(loaded?.groups).toEqual(["careful"]);
    expect(await projects.limited()).toEqual([
      { orgId: loaded?.orgId, slug: loaded?.slug, notes: loaded?.config.limited },
    ]);
    // A preview reads it under other settings, and leaves the project the factory uses alone.
    const stricter = InstanceConfig.parse({
      ...config,
      policies: {
        ...config.policies,
        minimum: { ...config.policies.minimum, autoApprove: "none" },
      },
    });
    const [previewed] = await projects.compliance(new Date(), stricter);
    expect(previewed).toMatchObject({ slug: "shop", problem: null });
    expect(previewed?.notes).toEqual(["risk: approves up to `none` risk by itself, not `medium`"]);
    expect((await projects.get(loaded?.id ?? "")).config.risk?.autoApprove).toBe("low");
    // The policies: its MCP servers may be named, its principles and skills arrive.
    expect(loaded?.organizationPrinciples).toEqual([
      { name: "security", text: "Never log secrets." },
    ]);
    expect(loaded?.organizationSkills).toEqual([
      { name: "notes", description: "For release notes.", text: "Group by feature." },
    ]);
    expect(await loaded?.tracker.listTickets()).toMatchObject([{ externalId: "0001-x" }]);
    // Its other repository, which its agents read.
    expect(loaded?.related).toMatchObject([
      { name: "api", repo: { host: "example.com", path: "acme/api" } },
    ]);
    const { rows: repositories } = await db.pool.query(
      "select url, factory_path from repositories where project_id = $1 order by url",
      [loaded?.id],
    );
    expect(repositories).toEqual([
      { url: "https://example.com/acme/api", factory_path: null },
      { url: expect.stringContaining("shop"), factory_path: "factory.yaml" },
    ]);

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

    // A model Claude Code cannot run goes to the agent's other runtime.
    const withOpenAi = (otherModels?: Record<string, unknown>) =>
      new ConfiguredProjects({
        config: InstanceConfig.parse({
          ...config,
          agents: {
            developer: {
              plugin: "claude-code",
              with: { image: `sha256:${"a".repeat(64)}` },
              ...(otherModels && { otherModels }),
            },
          },
        }),
        pool: db.pool,
        mirror: new GitMirror({ root: path.join(dir, "git"), protocols: ["file"] }),
        logger: { debug() {}, info() {}, warn() {}, error: (_, fields) => errors.push(fields) },
        plugins,
      });
    await commit({
      "factory.yaml": factory("developer").replace("anthropic/claude-opus-5-5", "openai/gpt-x"),
    });
    const both = withOpenAi({ plugin: "opencode", with: { image: `sha256:${"b".repeat(64)}` } });
    await both.prepare();
    const [openAi] = await both.list();
    expect(openAi?.agent("developer", "openai/gpt-x").image).toBe(`sha256:${"b".repeat(64)}`);
    expect(openAi?.agent("developer", "anthropic/claude-opus-5-5").image).toBe(
      `sha256:${"a".repeat(64)}`,
    );
    // Commands run with the tools of the agent that works on the project.
    expect(openAi?.image).toBe(`sha256:${"b".repeat(64)}`);

    // Without its image, the project says what to do; Claude's projects would keep working.
    delete process.env.NIGHTMILL_OPENCODE_IMAGE;
    const missing = withOpenAi({ plugin: "opencode" });
    await missing.prepare();
    errors.length = 0;
    expect(await missing.list()).toEqual([]);
    expect(errors.pop()).toMatchObject({
      reason: expect.stringContaining(
        "stages.implement.model: the agent `developer` runs openai/gpt-x with opencode, which is not available: its image is missing: run ./setup.sh again, or set images.agentOpenCode in Kubernetes",
      ),
    });

    // An agent added before its image was built: nightmill starts, and only its runs are refused.
    delete process.env.NIGHTMILL_CODEX_IMAGE;
    await commit({ "factory.yaml": factory("developer") });
    const added = new ConfiguredProjects({
      config: InstanceConfig.parse({
        ...config,
        agents: {
          developer: { plugin: "claude-code", with: { image: `sha256:${"a".repeat(64)}` } },
          codex: { plugin: "codex" },
        },
      }),
      pool: db.pool,
      mirror: new GitMirror({ root: path.join(dir, "git"), protocols: ["file"] }),
      logger: { debug() {}, info() {}, warn() {}, error: (_, fields) => errors.push(fields) },
      plugins,
    });
    await added.prepare();
    const [working] = await added.list();
    expect(working?.agent("developer", "anthropic/claude-opus-5-5").image).toBe(
      `sha256:${"a".repeat(64)}`,
    );
    expect(await added.agent("codex")).toBeUndefined();
    expect(await added.agent("developer")).toBeDefined();
  });
});

describe("openPool", () => {
  it("waits for a database that is still starting, then gives up", async () => {
    const directory = await mkdtemp(path.join(tmpdir(), "nightmill-pool-"));
    await writeFile(path.join(directory, "password"), "secret");
    const logged: string[] = [];
    const logger = {
      debug() {},
      info: (message: string) => logged.push(message),
      warn() {},
      error() {},
    };
    // Nothing listens on port 1.
    const config = InstanceConfig.parse({
      database: { host: "127.0.0.1", port: 1, passwordFile: path.join(directory, "password") },
    });
    const started = Date.now();
    await expect(openPool(config, logger, 3)).rejects.toMatchObject({ code: "ECONNREFUSED" });
    expect(Date.now() - started).toBeGreaterThanOrEqual(2000);
    expect(logged).toEqual(["waiting for the database"]);
    // Without waiting, as for the command line, the pool comes back at once.
    const pool = await openPool(config, logger);
    await pool.end();
    await rm(directory, { recursive: true });
  });
});

describe("trackerHost", () => {
  it("counts a tracker against its code host, or its address and account, without showing them", () => {
    expect(trackerHost("github", { label: "nightmill" }, "github")).toBe("scm:github");
    expect(trackerHost("git", {}, "github")).toBe("local:git");
    const one = trackerHost(
      "jira",
      { url: "https://acme.atlassian.net", project: "SHOP", emailSecret: "jira_email" },
      "github",
    );
    // Another project on the same site and account: the same limits.
    expect(
      trackerHost(
        "jira",
        { url: "https://acme.atlassian.net", project: "OPS", emailSecret: "jira_email" },
        "github",
      ),
    ).toBe(one);
    expect(
      trackerHost(
        "jira",
        { url: "https://other.atlassian.net", project: "SHOP", emailSecret: "jira_email" },
        "github",
      ),
    ).not.toBe(one);
    expect(one).toMatch(/^tracker:jira:[0-9a-f]{12}$/);
  });
});

describe.skipIf(!databaseUrl)("withAdvisoryLock", () => {
  let db: TestDatabase;
  beforeAll(async () => {
    db = await createTestDatabase();
  }, 60_000);
  afterAll(async () => {
    await db?.drop();
  });

  it("lets servers share a database only if they share the directory", async () => {
    await runMigrations(db.pool);
    const shared = await mkdtemp(path.join(tmpdir(), "nightmill-shared-"));
    const own = await mkdtemp(path.join(tmpdir(), "nightmill-own-"));
    try {
      // Alone: it starts.
      await joinServers(db.pool, shared, { instance: "server-a" });
      await db.pool.query(
        "insert into server_workers (worker_id, instance) values ('worker-a', 'server-a')",
      );
      // Beside a live server, on the same directory: it starts too.
      await joinServers(db.pool, shared, { instance: "server-b" });
      // On a directory of its own, it would lose the others' results.
      await expect(joinServers(db.pool, own, { instance: "server-c" })).rejects.toThrow(
        NotSharedError,
      );
      // Once the other went quiet, it may.
      await db.pool.query(
        "update server_workers set heartbeat_at = now() - interval '1 hour' where worker_id = 'worker-a'",
      );
      await joinServers(db.pool, own, { instance: "server-c" });
    } finally {
      await db.pool.query("delete from server_workers");
      await rm(shared, { recursive: true, force: true });
      await rm(own, { recursive: true, force: true });
    }
  });

  it("lets one process at a time do the work", async () => {
    let inside = 0;
    let most = 0;
    const work = async () => {
      inside++;
      most = Math.max(most, inside);
      await new Promise((resolve) => setTimeout(resolve, 30));
      inside--;
    };
    await Promise.all(
      Array.from({ length: 4 }, () => withAdvisoryLock(db.pool, "mirror:/x", work)),
    );
    expect(most).toBe(1);
    // A failure lets go too.
    await expect(
      withAdvisoryLock(db.pool, "mirror:/x", async () => Promise.reject(new Error("no"))),
    ).rejects.toThrow("no");
    await withAdvisoryLock(db.pool, "mirror:/x", work);
  });
});
