import { readFileSync } from "node:fs";
import path from "node:path";
import { Ajv2020 } from "ajv/dist/2020.js";
import { describe, expect, it } from "vitest";
import { parse as parseYaml } from "yaml";
import {
  type AgentStage,
  type DeployStage,
  deliveredPaths,
  type FactoryConfig,
  isDelivered,
  isProtected,
  pipelineOf,
  previewUrl,
  type Stage,
} from "./config.js";
import { factoryJsonSchema } from "./json-schema.js";
import {
  checkLibraryStage,
  type FactoryError,
  formatFactoryError,
  parseFactoryYaml,
} from "./parse.js";
import { nextTime } from "./schedule.js";

const repoRoot = path.resolve(import.meta.dirname, "../../../..");
const exampleText = readFileSync(path.join(repoRoot, "examples/factory.yaml"), "utf8");

function valid(text: string): FactoryConfig {
  const result = parseFactoryYaml(text);
  if (!result.ok) throw new Error(result.errors.map((e) => formatFactoryError(e)).join("\n"));
  return result.config;
}

function invalid(text: string): FactoryError[] {
  const result = parseFactoryYaml(text);
  if (result.ok) throw new Error("expected the file to be invalid");
  return result.errors;
}

function stage<K extends Stage["kind"]>(config: FactoryConfig, name: string, kind: K) {
  const found = config.stages.find((s) => s.name === name);
  expect(found?.kind).toBe(kind);
  return found as Extract<Stage, { kind: K }>;
}

/** Minimal valid file plus the given stages block. */
const withStages = (stages: string, header = "models:\n  default: anthropic/claude-sonnet\n") =>
  `version: 1\n${header}stages:\n${stages}`;

describe("the example from examples/factory.yaml", () => {
  const config = valid(exampleText);

  it("keeps the stages in the order they are listed", () => {
    expect(config.stages.map((s) => s.name)).toEqual([
      "requirements",
      "story",
      "architecture",
      "planning",
      "implementation",
      "tests",
      "verification",
      "deploy",
    ]);
  });

  it("resolves model aliases, falling back to models.default", () => {
    expect(stage(config, "requirements", "agent").model).toBe("anthropic/claude-opus");
    expect(stage(config, "story", "agent").model).toBe("anthropic/claude-sonnet");
  });

  it("reads the sandbox image", () => {
    const yaml = (sandbox: string) =>
      parseFactoryYaml(`version: 1\nsandbox: ${sandbox}\nstages: { review: { gate: manual } }\n`);
    const read = yaml("{ dockerfile: repo://.nightmill/sandbox/Dockerfile, network: npm }");
    expect(read.ok && read.config.sandbox).toEqual({
      dockerfile: "repo://.nightmill/sandbox/Dockerfile",
      network: ["npm"],
    });
    const closed = yaml("{ dockerfile: repo://sandbox/Dockerfile }");
    expect(closed.ok && closed.config.sandbox?.network).toEqual([]);
    for (const dockerfile of ["repo://Dockerfile", "sandbox/Dockerfile", "repo://a//b"]) {
      expect(yaml(`{ dockerfile: "${dockerfile}" }`).ok).toBe(false);
    }
  });

  it("reads gates, approvers, tools and network", () => {
    const architecture: AgentStage = stage(config, "architecture", "agent");
    expect(architecture.gate).toEqual({ mode: "review", approvers: ["role:architect"] });
    const implementation = stage(config, "implementation", "agent");
    expect(implementation.mcp).toEqual(["github", "postgres-readonly"]);
    expect(implementation.network).toEqual(["vpn-internal"]);
    expect(stage(config, "tests", "tests").suites).toEqual([
      "unit",
      "integration",
      "visual",
      "e2e",
    ]);
  });

  it("keeps the folders the suites record to, for the run of their stage", () => {
    const parsed = parseFactoryYaml(`version: 1
suites:
  unit: { command: pnpm test }
  e2e: { command: pnpm e2e, recordings: test-results/ }
  shots: { command: pnpm shots, recordings: test-results/ }
stages:
  tests: { suites: [unit, e2e, shots], gate: auto }
`);
    expect(parsed.ok && stage(parsed.config, "tests", "tests").run?.recordings).toEqual([
      "test-results/",
    ]);
    for (const folder of ["/abs", "../up", "a/../../b", "a b"]) {
      const bad = parseFactoryYaml(`version: 1
suites:
  e2e: { command: pnpm e2e, recordings: "${folder}" }
stages:
  tests: { suites: [e2e], gate: auto }
`);
      expect(bad.ok, folder).toBe(false);
    }
  });

  it("gives each deploy environment its own gate, in rollout order", () => {
    const deploy: DeployStage = stage(config, "deploy", "deploy");
    expect(deploy.environments).toEqual([
      {
        name: "staging",
        gate: { mode: "auto", approvers: [] },
        pipeline: {
          workflow: "deploy.yml",
          ref: "branch",
          inputs: { environment: "<environment>" },
          timeout: 60,
        },
      },
      { name: "production", gate: { mode: "manual", approvers: [] } },
    ]);
  });

  it("keeps extends and principles", () => {
    expect(config.extends).toBe("org://defaults");
    expect(config.principles).toEqual(["repo://docs/principles/*.md"]);
  });
});

describe("defaults", () => {
  it("uses a review gate when none is set, for stages and environments", () => {
    const config = valid(
      withStages("  build: { agent: developer }\n  deploy:\n    environments: { prod: {} }\n"),
    );
    expect(stage(config, "build", "agent").gate).toEqual({ mode: "review", approvers: [] });
    expect(stage(config, "deploy", "deploy").environments[0]?.gate.mode).toBe("review");
  });

  it("shows where a deployed ticket can be looked at, and only at http(s) addresses", () => {
    const config = valid(
      withStages(
        "  build: { agent: developer }\n  deploy:\n    environments:\n      pr: { url: 'https://<ticket>.preview.example.com/' }\n",
      ),
    );
    const [pr] = stage(config, "deploy", "deploy").environments;
    expect(pr && previewUrl(pr, "0001-cart")).toBe("https://0001-cart.preview.example.com/");
    for (const url of ["javascript:alert(1)", "https://<branch>.example.com", "ftp://x"]) {
      const errors = invalid(
        withStages(
          `  build: { agent: developer }\n  deploy:\n    environments:\n      pr: { url: '${url}' }\n`,
        ),
      );
      expect(errors[0]?.path).toBe("stages.deploy.environments.pr.url");
    }
  });

  it("accepts a manual stage without agent, and passes plugin settings through", () => {
    const config = valid(
      withStages("  sign-off:\n    gate: manual\n    with: { checklist: release.md }\n", ""),
    );
    const signOff = stage(config, "sign-off", "manual");
    expect(signOff.settings).toEqual({ checklist: "release.md" });
    expect(config.models).toEqual({});
  });

  it("accepts a concrete model without any aliases", () => {
    const config = valid(
      withStages("  build: { agent: developer, model: ollama/qwen-coder }\n", ""),
    );
    expect(stage(config, "build", "agent").model).toBe("ollama/qwen-coder");
  });

  it("reads the documents a stage delivers, and fills in the ticket", () => {
    const config = valid(
      withStages(
        "  story: { agent: analyst, delivers: docs/stories/<ticket>.md }\n" +
          "  plan: { agent: architect, delivers: [docs/plans/<ticket>.md, docs/adr/<ticket>.md] }\n" +
          "  build: { agent: developer }\n",
      ),
    );
    expect(stage(config, "story", "agent").delivers).toEqual(["docs/stories/<ticket>.md"]);
    expect(deliveredPaths(stage(config, "plan", "agent"), "shop-9")).toEqual([
      "docs/plans/shop-9.md",
      "docs/adr/shop-9.md",
    ]);
    expect(deliveredPaths(stage(config, "build", "agent"), "shop-9")).toEqual([]);
    for (const path of [
      "/etc/x",
      "docs/../x",
      "../",
      "/",
      "docs//",
      "docs/*.md",
      "docs/<id>.md",
      "a//b",
    ]) {
      expect(invalid(withStages(`  story: { agent: analyst, delivers: "${path}" }\n`))).toEqual([
        expect.objectContaining({ path: "stages.story.delivers" }),
      ]);
    }
    // A folder, with any file in it.
    expect(
      parseFactoryYaml(withStages("  model: { agent: architect, delivers: [architecture/] }\n")).ok,
    ).toBe(true);
    expect(isDelivered("architecture/shop.c4", ["architecture/"])).toBe(true);
    expect(isDelivered("architecture/a/b.c4", ["architecture/"])).toBe(true);
    expect(isDelivered("architecture.md", ["architecture/"])).toBe(false);
    expect(isDelivered("docs/adr/x.md", ["docs/adr/x.md"])).toBe(true);
    expect(isDelivered("docs/adr/x.md.bak", ["docs/adr/x.md"])).toBe(false);
    expect(invalid(withStages("  tests: { suites: [unit], delivers: a.md }\n"))).toEqual([
      expect.objectContaining({ message: "`delivers` needs an `agent`" }),
    ]);
  });
});

describe("errors", () => {
  it.each([
    [
      "an unknown gate",
      withStages("  build: { agent: developer, gate: automatic }\n"),
      { path: "stages.build.gate", message: "expected one of", line: 5 },
    ],
    [
      "a misspelled field",
      withStages("  build:\n    agent: developer\n    aprovers: [role:dev]\n"),
      { path: "stages.build.aprovers", message: "unknown field", line: 7 },
    ],
    [
      "an invalid stage name",
      withStages("  Build: { agent: developer }\n"),
      { path: "stages.Build", message: "invalid name `Build`", line: 5 },
    ],
    [
      "a missing version",
      "stages:\n  build: { gate: manual }\n",
      { path: "version", message: "expected 1", line: 1 },
    ],
    [
      "an undefined model alias",
      withStages("  build: { agent: developer, model: plannr }\n"),
      { path: "stages.build.model", message: "`plannr` is not defined", line: 5 },
    ],
    [
      "an agent without any model",
      withStages("  build: { agent: developer }\n", ""),
      { path: "stages.build.agent", message: "no `models.default`", line: 3 },
    ],
    [
      "a stage that does nothing",
      withStages("  build: { gate: auto }\n"),
      {
        path: "stages.build",
        message: "needs `agent`, `suites`, `environments` or `kind`",
        line: 5,
      },
    ],
    [
      "an agent after the last merge",
      withStages(
        "  build: { agent: developer }\n  merge: { kind: merge }\n  docs: { agent: developer }\n",
      ),
      { path: "stages.docs", message: "put a `merge` stage after this one", line: 7 },
    ],
    [
      "a notify stage without channels",
      withStages("  build: { agent: developer }\n  tell: { kind: notify }\n"),
      { path: "stages.tell.to", message: "names the channels", line: 6 },
    ],
    [
      "a gate on a merge stage",
      withStages("  build: { agent: developer }\n  merge: { kind: merge, gate: review }\n"),
      { path: "stages.merge.gate", message: "a `merge` stage has no `gate`", line: 6 },
    ],
    [
      "work sent back to a later stage",
      withStages(
        "  tests: { kind: approval, onFail: { sendBackTo: build } }\n  build: { agent: developer }\n",
      ),
      { path: "stages.tests.onFail.sendBackTo", message: "`build` is no stage before", line: 5 },
    ],
    [
      "onFail on a stage that cannot fail",
      withStages("  build: { agent: developer, onFail: { block: true } }\n"),
      { path: "stages.build.onFail", message: "only tests, checks, reviews", line: 5 },
    ],
    [
      "limits on a stage without runs",
      withStages(
        "  build: { agent: developer }\n  ok: { kind: approval, limits: { timeout: 5 } }\n",
      ),
      { path: "stages.ok.limits", message: "only stages with runs", line: 6 },
    ],
    [
      "rounds twice on a review",
      withStages(
        "  build: { agent: developer }\n  look: { kind: review, onFail: { rounds: 1 } }\n",
      ),
      { path: "stages.look.onFail", message: "in its own `rounds`", line: 6 },
    ],
    [
      "a misspelled condition",
      withStages("  build: { agent: developer, when: { path: [src] } }\n"),
      { path: "stages.build.when.path", message: "unknown field", line: 5 },
    ],
    [
      "a risk that is no level",
      withStages("  build: { agent: developer, when: { not: { risk: { atLeast: huge } } } }\n"),
      { path: "stages.build.when.not.risk.atLeast", message: "expected one of", line: 5 },
    ],
    [
      "a review with nothing to review",
      withStages("  look: { kind: review }\n  build: { agent: developer }\n"),
      { path: "stages.look.kind", message: "comes after a stage an agent works in", line: 5 },
    ],
    [
      "a review that would deliver",
      withStages("  build: { agent: developer }\n  look: { kind: review, delivers: docs/a.md }\n"),
      { path: "stages.look.delivers", message: "a `review` stage has no `delivers`", line: 6 },
    ],
    [
      "rounds on an agent stage",
      withStages("  build: { agent: developer, rounds: 2 }\n"),
      { path: "stages.build.rounds", message: "only a `review` stage has `rounds`", line: 5 },
    ],
    [
      "a review with an undefined model",
      withStages("  build: { agent: developer }\n  look: { kind: review, model: smart }\n"),
      { path: "stages.look.model", message: "`smart` is not defined", line: 6 },
    ],
    [
      "a gate on an approval stage",
      withStages("  build: { agent: developer }\n  ok: { kind: approval, gate: manual }\n"),
      { path: "stages.ok.gate", message: "an `approval` stage has no `gate`", line: 6 },
    ],
    [
      "approvers on a risk stage",
      withStages("  build: { agent: developer }\n  rate: { kind: risk, approvers: [role:lead] }\n"),
      { path: "stages.rate.approvers", message: "a `risk` stage has no `approvers`", line: 6 },
    ],
    [
      "an approval about deployments",
      withStages("  build: { agent: developer }\n  ok: { kind: approval, gateKind: deploy }\n"),
      { path: "stages.ok.gateKind", message: "expected one of", line: 6 },
    ],
    [
      "a message on a stage that does not notify",
      withStages("  build: { agent: developer, message: hi }\n"),
      { path: "stages.build.message", message: "only a `notify` stage", line: 5 },
    ],
    [
      "a stage with two kinds",
      withStages("  build: { agent: developer, suites: [unit] }\n"),
      { path: "stages.build.suites", message: "only one of", line: 5 },
    ],
    [
      "an agent on a manual stage",
      withStages("  build: { agent: developer, gate: manual }\n"),
      { path: "stages.build.agent", message: "done by a human", line: 5 },
    ],
    [
      "agent settings without an agent",
      withStages("  tests: { suites: [unit], mcp: [github] }\n"),
      { path: "stages.tests.mcp", message: "needs an `agent`", line: 5 },
    ],
    [
      "approvers on an auto gate",
      withStages("  build: { agent: developer, gate: auto, approvers: [role:dev] }\n"),
      { path: "stages.build.approvers", message: "`auto` gate has no approvers", line: 5 },
    ],
    [
      "a gate on a deploy stage",
      withStages("  deploy:\n    gate: auto\n    environments: { prod: { gate: manual } }\n"),
      { path: "stages.deploy.gate", message: "one gate per environment", line: 6 },
    ],
    [
      "approvers on an auto environment",
      withStages(
        "  deploy:\n    environments:\n      prod: { gate: auto, approvers: [role:ops] }\n",
      ),
      {
        path: "stages.deploy.environments.prod.approvers",
        message: "`auto` gate has no approvers",
        line: 7,
      },
    ],
    [
      "an invalid approver",
      withStages("  build: { agent: developer, approvers: [architect] }\n"),
      { path: "stages.build.approvers.0", message: "must be `role:<name>`", line: 5 },
    ],
    [
      "no stages",
      "version: 1\nstages: {}\n",
      { path: "stages", message: "at least one stage", line: 2 },
    ],
  ])("reports %s with its position", (_name, text, expected) => {
    const errors = invalid(text);
    expect(errors).toContainEqual(
      expect.objectContaining({
        path: expected.path,
        message: expect.stringContaining(expected.message),
        line: expected.line,
      }),
    );
  });

  it("reads tasks, each with a pipeline of its own", () => {
    const result = parseFactoryYaml(
      withStages(`  build: { agent: developer }
tasks:
  update:
    on: { schedule: "0 6 * * 1", timeZone: Europe/Berlin }
    agent: developer
    prompt: repo://update.md
    network: npm
    gate: auto
`),
    );
    if (!result.ok) throw new Error(JSON.stringify(result.errors));
    const { config } = result;
    expect(config.tasks).toMatchObject([
      {
        name: "update",
        on: { type: "schedule", schedule: "0 6 * * 1", timeZone: "Europe/Berlin" },
        stage: { kind: "agent", name: "update", network: ["npm"], gate: { mode: "auto" } },
      },
    ]);
    expect(pipelineOf(config, null).stages.map(({ name }) => name)).toEqual(["build"]);
    expect(pipelineOf(config, "update").stages.map(({ name }) => name)).toEqual(["update"]);
    expect(pipelineOf(config, "gone").stages).toEqual([]);
  });

  it("reads tasks that run a command", () => {
    const task = (fields: string) => {
      const result = parseFactoryYaml(
        withStages(
          `  build: { agent: developer }\ntasks:\n  e2e: { on: { push: true }, ${fields} }\n`,
        ),
      );
      return result.ok ? result.config.tasks[0]?.stage : result.errors.map((e) => e.message);
    };
    expect(task('command: "pnpm e2e", network: npm')).toEqual({
      kind: "command",
      name: "e2e",
      command: "pnpm e2e",
      network: ["npm"],
    });
    expect(task("network: npm")).toEqual(["needs one of `agent`, `command` or `pipeline`"]);
    // A release by the CI, at the default branch unless it names another ref.
    expect(task("pipeline: { workflow: release.yml, inputs: { version: next } }")).toEqual({
      kind: "command",
      name: "e2e",
      command: "",
      network: [],
      pipeline: {
        workflow: "release.yml",
        ref: "default",
        inputs: { version: "next" },
        timeout: 60,
      },
    });
    expect(task("pipeline: { workflow: release.yml, ref: branch }")).toEqual([
      "a task has no branch of its own: use `default` or a name",
    ]);
    expect(task('pipeline: { workflow: release.yml }, command: "x"')).toEqual([
      "needs one of `agent`, `command` or `pipeline`",
    ]);
    expect(task('agent: developer, prompt: "repo://x.md", command: x')).toHaveLength(1);
    expect(task("agent: developer")).toEqual(["needs a `prompt` for its agent"]);
    expect(task("command: x, gate: auto, model: a/b")).toEqual([
      "`model` needs an `agent`",
      "`gate` needs an `agent`",
    ]);
  });

  it("reads tasks that learn", () => {
    const read = (fields: string, principles = '["repo://rules.md"]') => {
      const result = parseFactoryYaml(
        withStages(
          `  build: { agent: developer }\ntasks:\n  learn: { learn: true, ${fields} }\nprinciples: ${principles}\n`,
        ),
      );
      return result.ok ? result.config.tasks[0] : result.errors.map((e) => e.message);
    };
    const on = 'on: { schedule: "0 6 * * 1" }';
    expect(read(`${on}, agent: developer`)).toMatchObject({
      learn: true,
      stage: { kind: "agent", gate: { mode: "review" }, autoApprove: false },
    });
    expect(read(`${on}, command: x`)).toEqual(["`learn` needs an `agent`"]);
    expect(read("on: { push: true }, agent: developer")).toEqual(["`learn` needs a `schedule`"]);
    expect(read(`${on}, agent: developer, gate: auto`)).toEqual([
      expect.stringContaining("a person has to review"),
    ]);
    expect(read(`${on}, agent: developer`, "[]")).toEqual([
      "needs `principles` in the repository to improve",
    ]);
  });

  it("reads tasks for alerts, whose work a person always approves", () => {
    const read = (fields: string) => {
      const result = parseFactoryYaml(
        withStages(
          `  build: { agent: developer }\ntasks:\n  fix: { on: { alert: true }, ${fields} }\n`,
        ),
      );
      return result.ok ? result.config.tasks[0] : result.errors.map((e) => e.message);
    };
    expect(read('agent: developer, prompt: "repo://fix.md"')).toMatchObject({
      on: { type: "alert" },
      stage: { kind: "agent", gate: { mode: "review" }, autoApprove: false },
    });
    expect(read('agent: developer, prompt: "repo://fix.md", gate: auto')).toEqual([
      "a person has to review work on an alert; use `review`",
    ]);
    expect(read("command: ./fix.sh")).toEqual(["an alert needs an `agent` to work on it"]);
  });

  it("reads tasks for follow-ups, which need no prompt and a person's approval", () => {
    const read = (fields: string) => {
      const result = parseFactoryYaml(
        withStages(
          `  build: { agent: developer }\ntasks:\n  follow-up: { on: { followUps: true }, ${fields} }\n`,
        ),
      );
      return result.ok ? result.config.tasks[0] : result.errors.map((e) => e.message);
    };
    expect(read("agent: developer")).toMatchObject({
      on: { type: "follow-ups" },
      stage: { kind: "agent", gate: { mode: "review" }, autoApprove: false },
    });
    expect(read("agent: developer, gate: auto")).toEqual([
      "a person has to review work on a follow-up; use `review`",
    ]);
    expect(read("command: ./x.sh")).toEqual(["follow-ups need an `agent` to work on them"]);
  });

  it("reads the events that start a task", () => {
    const on = (trigger: string) => {
      const result = parseFactoryYaml(
        withStages(
          `  build: { agent: developer }\ntasks:\n  t: { on: ${trigger}, agent: developer, prompt: "repo://t.md" }\n`,
        ),
      );
      return result.ok ? result.config.tasks[0]?.on : result.errors.map((e) => e.message);
    };
    expect(on("{ push: true }")).toEqual({ type: "push" });
    expect(on('{ tag: "v*" }')).toEqual({ type: "tag", pattern: "v*" });
    expect(on('{ pullRequest: updated, authors: ["*"], branches: release/* }')).toEqual({
      type: "pull-request",
      event: "updated",
      authors: ["*"],
      branches: ["release/*"],
    });
    expect(on("{ pullRequest: opened }")).toEqual([expect.stringContaining("in `authors`")]);
    expect(on("{}")).toEqual([expect.stringContaining("exactly one of")]);
    expect(on('{ push: true, tag: "v*" }')).toEqual([expect.stringContaining("exactly one of")]);
    expect(on("{ push: true, authors: [jo], timeZone: UTC }")).toHaveLength(2);
  });

  it.each([
    ["schedule", '{ schedule: "61 6 * * 1" }', "minute"],
    ["schedule", '{ schedule: "@daily" }', "five fields"],
    ["schedule", '{ schedule: "0 0 30 2 *" }', "never due"],
    ["timeZone", '{ schedule: "0 6 * * *", timeZone: Bonn }', "no time zone `Bonn`"],
  ])("reports a trigger with a wrong %s: %s", (field, on, message) => {
    const text = withStages(
      `  build: { agent: developer }\ntasks:\n  t: { on: ${on}, agent: developer, prompt: "repo://t.md" }\n`,
    );
    expect(invalid(text)).toMatchObject([
      { path: `tasks.t.on.${field}`, message: expect.stringContaining(message) },
    ]);
  });

  it("finds the next time of a schedule, also when the clocks change", () => {
    const at = (schedule: string, after: string) =>
      nextTime({ schedule, timeZone: "Europe/Berlin" }, new Date(after))?.toISOString();
    expect(at("0 6 * * 1", "2026-12-13T14:00:00Z")).toBe("2026-12-14T05:00:00.000Z");
    expect(at("0 6 * * 1", "2026-12-14T05:00:00Z")).toBe("2026-12-21T05:00:00.000Z");
    // There is no 2:30 on this day.
    expect(at("30 2 * * *", "2026-03-28T12:00:00Z")).toBe("2026-03-29T01:00:00.000Z");
  });

  it("reports YAML syntax errors and duplicate keys with their position", () => {
    expect(invalid("version: 1\nstages:\n  a: {agent: x\n")[0]).toMatchObject({
      path: "",
      line: 4,
    });
    expect(invalid("version: 1\nversion: 1\nstages: {}\n")[0]).toMatchObject({
      message: expect.stringContaining("unique"),
      line: 2,
    });
  });

  it("rejects an empty file and a file that is not a mapping", () => {
    expect(invalid("").map((e) => e.path)).toContain("version");
    expect(invalid("- just\n- a list\n")[0]?.message).toContain("expected object");
  });

  it("formats errors like a compiler", () => {
    const error: FactoryError = { path: "stages.a.gate", message: "bad", line: 3, column: 9 };
    expect(formatFactoryError(error, "factory.yaml")).toBe("factory.yaml:3:9 stages.a.gate: bad");
    expect(formatFactoryError({ path: "", message: "bad" })).toBe("factory.yaml bad");
  });
});

describe("merge and notify stages", () => {
  it("are read with what they say, in the order they are listed", () => {
    const config = valid(
      withStages(
        "  build: { agent: developer }\n  merge: { kind: merge }\n  tell: { kind: notify, to: [releases, ops], message: Shipped. }\n  check: { gate: manual }\n",
      ),
    );
    expect(config.stages.map(({ kind }) => kind)).toEqual(["agent", "merge", "notify", "manual"]);
    expect(config.stages[1]).toEqual({ kind: "merge", name: "merge", network: [], settings: {} });
    expect(config.stages[2]).toMatchObject({ to: ["releases", "ops"], message: "Shipped." });
  });

  it("may merge again what stages after a merge change, and deploy after the last merge", () => {
    const config = valid(
      withStages(
        "  build: { agent: developer }\n  merge: { kind: merge }\n  changelog: { agent: developer }\n  again: { kind: merge }\n  deploy: { environments: { production: { gate: auto } } }\n",
      ),
    );
    expect(config.stages.map(({ kind }) => kind)).toEqual([
      "agent",
      "merge",
      "agent",
      "merge",
      "deploy",
    ]);
  });
});

describe("stages of the organization's library", () => {
  const library = {
    "pci-review": {
      kind: "review",
      description: "PCI DSS review",
      prompt: "repo://.nightmill/pci.md",
      when: { paths: ["payments/**"] },
      onFail: { block: true },
    },
  };
  const parse = (stages: string, stagesOf: Record<string, Record<string, unknown>> = library) =>
    parseFactoryYaml(withStages(stages), { stages: stagesOf });

  it("are what the library says, marked as from there", () => {
    const result = parse("  build: { agent: developer }\n  pci: { uses: org://pci-review }\n");
    if (!result.ok) throw new Error(JSON.stringify(result.errors));
    expect(result.config.stages[1]).toEqual({
      kind: "review",
      name: "pci",
      description: "PCI DSS review",
      prompt: "repo://.nightmill/pci.md",
      when: { paths: ["payments/**"] },
      onFail: { block: true },
      rounds: 1,
      network: [],
      settings: {},
      from: "org://pci-review",
    });
  });

  it("pin a version of the library's stage, which must exist", () => {
    const versions = {
      ...library,
      "pci-review@1": { kind: "review", prompt: "repo://old.md" },
    };
    const pinned = parse(
      "  build: { agent: developer }\n  pci: { uses: org://pci-review@1 }\n",
      versions,
    );
    if (!pinned.ok) throw new Error(JSON.stringify(pinned.errors));
    expect(pinned.config.stages[1]).toMatchObject({
      prompt: "repo://old.md",
      from: "org://pci-review@1",
    });
    const missing = parse(
      "  build: { agent: developer }\n  pci: { uses: org://pci-review@7 }\n",
      versions,
    );
    expect(missing.ok ? [] : missing.errors.map(({ message }) => message)).toEqual([
      "your organization's library has no version 7 of `pci-review`",
    ]);
  });

  it("take only a description from the project, and must exist", () => {
    const changed = parse(
      "  build: { agent: developer }\n  pci: { uses: org://pci-review, description: Ours, rounds: 3 }\n",
    );
    expect(changed.ok ? [] : changed.errors).toEqual([
      expect.objectContaining({
        path: "stages.pci.rounds",
        message: expect.stringContaining("here only `description`"),
        line: 6,
      }),
    ]);
    const unknown = parse("  build: { agent: developer }\n  pci: { uses: org://nope }\n");
    expect(unknown.ok ? [] : unknown.errors).toEqual([
      expect.objectContaining({
        path: "stages.pci.uses",
        message: "your organization's library has no stage `nope`",
      }),
    ]);
    // Without the library, as an editor checks the file.
    const alone = parseFactoryYaml(
      withStages("  build: { agent: developer }\n  pci: { uses: org://pci-review }\n"),
    );
    expect(alone.ok ? [] : alone.errors).toContainEqual(
      expect.objectContaining({
        path: "stages.pci.uses",
        message: expect.stringContaining("has no stage `pci-review` here"),
      }),
    );
  });

  it("are checked on their own, as far as they can be without a pipeline", () => {
    expect(checkLibraryStage(library["pci-review"])).toEqual([]);
    expect(checkLibraryStage({ kind: "review", colour: "red" })).toEqual([
      expect.objectContaining({ path: "colour" }),
    ]);
    expect(checkLibraryStage({ uses: "org://other" })).toEqual([
      { path: "uses", message: "a stage of the library cannot use another one" },
    ]);
  });

  it("are checked as the project's own stages are, where the project uses them", () => {
    const broken = parse("  build: { agent: developer }\n  pci: { uses: org://pci-review }\n", {
      "pci-review": { kind: "review", delivers: "docs/x.md" },
    });
    expect(broken.ok ? [] : broken.errors).toContainEqual(
      expect.objectContaining({ path: "stages.pci.delivers" }),
    );
  });
});

describe("check stages", () => {
  const image = `ghcr.io/acme/scanner@sha256:${"a".repeat(64)}`;
  const secrets = {
    kind: "check",
    description: "Secrets in the code",
    image,
    with: { rules: "strict" },
    failOn: "medium",
    onFail: { sendBackTo: "build" },
    limits: { timeout: 10 },
  };

  it("come from the organization's library, with their image, command and threshold", () => {
    const result = parseFactoryYaml(
      withStages("  build: { agent: developer }\n  secrets: { uses: org://secrets }\n"),
      { stages: { secrets } },
    );
    if (!result.ok) throw new Error(JSON.stringify(result.errors));
    expect(result.config.stages[1]).toEqual({
      kind: "check",
      name: "secrets",
      description: "Secrets in the code",
      image,
      command: ["nightmill-check"],
      failOn: "medium",
      onFail: { sendBackTo: "build" },
      limits: { timeout: 10 },
      network: [],
      settings: { rules: "strict" },
      from: "org://secrets",
    });
    expect(checkLibraryStage(secrets)).toEqual([]);
    expect(checkLibraryStage({ kind: "check", image, command: ["scan", "--all"] })).toEqual([]);
  });

  it("are not written in a project's own file: they run an image on its code", () => {
    const own = parseFactoryYaml(
      withStages(`  build: { agent: developer }\n  secrets: { kind: check, image: "${image}" }\n`),
    );
    expect(own.ok ? [] : own.errors).toEqual([
      expect.objectContaining({
        path: "stages.secrets.kind",
        message: expect.stringContaining("your organization defines it"),
        line: 6,
      }),
    ]);
  });

  it("name an image pinned by its digest, and only they have one", () => {
    const used = (stage: Record<string, unknown>) => {
      const result = parseFactoryYaml(
        withStages("  build: { agent: developer }\n  secrets: { uses: org://secrets }\n"),
        { stages: { secrets: stage } },
      );
      return result.ok ? [] : result.errors.map(({ path, message }) => ({ path, message }));
    };
    expect(used({ kind: "check" })).toEqual([
      { path: "stages.secrets.image", message: "a `check` stage names its `image`" },
    ]);
    expect(checkLibraryStage({ kind: "check", image: "ghcr.io/acme/scanner:latest" })).toEqual([
      expect.objectContaining({ path: "image", message: expect.stringContaining("by its digest") }),
    ]);
    expect(used({ kind: "check", image, gate: "auto" })).toEqual([
      { path: "stages.secrets.gate", message: "a `check` stage has no `gate`" },
    ]);
    expect(used({ agent: "developer", failOn: "low" })).toEqual([
      { path: "stages.secrets.failOn", message: "only a `check` stage has `failOn`" },
    ]);
  });
});

describe("external stages", () => {
  const board = {
    kind: "external",
    url: "https://changes.example.com/hook",
    secret: "change_board",
  };

  it("come from the organization, with their address, secret and how long they wait", () => {
    const result = parseFactoryYaml(
      withStages("  build: { agent: developer }\n  board: { uses: org://board }\n"),
      {
        stages: {
          board: { ...board, answerWithin: 24, with: { group: "CAB" }, onFail: { block: true } },
        },
      },
    );
    if (!result.ok) throw new Error(JSON.stringify(result.errors));
    expect(result.config.stages[1]).toEqual({
      kind: "external",
      name: "board",
      system: { kind: "webhook", url: "https://changes.example.com/hook", secret: "change_board" },
      answerWithin: 24,
      onFail: { block: true },
      network: [],
      settings: { group: "CAB" },
      from: "org://board",
    });
    expect(checkLibraryStage(board)).toEqual([]);
  });

  it("are not written in a project's own file: they send its data out", () => {
    const own = parseFactoryYaml(
      withStages(
        "  build: { agent: developer }\n  board: { kind: external, url: https://x.example.com, secret: s }\n",
      ),
    );
    expect(own.ok ? [] : own.errors.map(({ path, message }) => ({ path, message }))).toEqual([
      {
        path: "stages.board.kind",
        message: expect.stringContaining("sends the ticket's data to another system"),
      },
    ]);
  });

  it("call an https address, with a secret, and only they have those", () => {
    const used = (stage: Record<string, unknown>) => {
      const result = parseFactoryYaml(
        withStages("  build: { agent: developer }\n  board: { uses: org://board }\n"),
        { stages: { board: stage } },
      );
      return result.ok ? [] : result.errors.map(({ path, message }) => ({ path, message }));
    };
    expect(used({ kind: "external" })).toEqual([
      {
        path: "stages.board.url",
        message:
          "an `external` stage names the `url` it calls, or its `pipeline`, `jira` or `servicenow`",
      },
    ]);
    expect(used({ kind: "external", url: "https://x.example.com" })).toEqual([
      {
        path: "stages.board.secret",
        message: "an `external` stage names the `secret` that signs its calls and answers",
      },
    ]);
    expect(checkLibraryStage({ ...board, url: "http://changes.example.com" })).toEqual([
      expect.objectContaining({
        path: "url",
        message: "must be an address starting with https://",
      }),
    ]);
    expect(used({ agent: "developer", secret: "x" })).toEqual([
      { path: "stages.board.secret", message: "only an `external` stage has `secret`" },
    ]);
    expect(used({ ...board, network: "npm" })).toEqual([
      { path: "stages.board.network", message: "an `external` stage has no `network`" },
    ]);
  });
});

describe("external stages that ask Jira, ServiceNow or the CI/CD", () => {
  const used = (stage: Record<string, unknown>, own = false) => {
    const result = own
      ? parseFactoryYaml(
          withStages(`  build: { agent: developer }\n  board: ${JSON.stringify(stage)}\n`),
        )
      : parseFactoryYaml(
          withStages("  build: { agent: developer }\n  board: { uses: org://board }\n"),
          {
            stages: { board: stage },
          },
        );
    return result.ok
      ? { stage: result.config.stages[1] }
      : { errors: result.errors.map(({ path, message }) => ({ path, message })) };
  };

  it("open a Jira issue, with the statuses that decide", () => {
    const jira = {
      url: "https://acme.atlassian.net/",
      email: "bot@acme.example",
      project: "CAB",
      approved: ["Approved"],
      rejected: ["Declined", "Won't do"],
    };
    expect(used({ kind: "external", secret: "jira", jira }).stage).toMatchObject({
      system: {
        kind: "jira",
        url: "https://acme.atlassian.net",
        email: "bot@acme.example",
        project: "CAB",
        issueType: "Task",
        approved: ["Approved"],
        rejected: ["Declined", "Won't do"],
        fields: {},
        secret: "jira",
      },
      answerWithin: 72,
    });
    expect(used({ kind: "external", jira }).errors).toEqual([
      {
        path: "stages.board.secret",
        message: "an `external` stage names the `secret` it signs in to Jira with",
      },
    ]);
    expect(
      used({ kind: "external", secret: "s", jira: { ...jira, project: "cab" } }).errors?.[0]?.path,
    ).toBe("stages.board.jira.project");
  });

  it("open a ServiceNow change request, and ask only one system", () => {
    const servicenow = { url: "https://acme.service-now.com", fields: { type: "normal" } };
    expect(used({ kind: "external", secret: "snow", servicenow }).stage).toMatchObject({
      system: {
        kind: "servicenow",
        url: "https://acme.service-now.com",
        fields: { type: "normal" },
      },
    });
    expect(
      used({ kind: "external", secret: "s", servicenow, url: "https://x.example.com" }).errors,
    ).toEqual([
      {
        path: "stages.board.servicenow",
        message: "an `external` stage asks one system: `url` or `servicenow`",
      },
    ]);
    expect(used({ kind: "external", secret: "s", servicenow, with: { a: 1 } }).errors).toEqual([
      {
        path: "stages.board.with",
        message:
          "only an `external` stage with a `url` sends `with`; Jira and ServiceNow take `fields`",
      },
    ]);
  });

  it("start the project's pipeline, which a project may write itself", () => {
    const pipeline = { workflow: "approve.yml", inputs: { environment: "production" } };
    expect(used({ kind: "external", pipeline }, true).stage).toMatchObject({
      kind: "external",
      system: {
        kind: "pipeline",
        pipeline: { workflow: "approve.yml", ref: "branch", inputs: { environment: "production" } },
      },
    });
    expect(
      used({ kind: "external", pipeline: { ...pipeline, timeout: 5 }, secret: "s" }).errors,
    ).toEqual(
      [
        {
          path: "stages.board.pipeline",
          message: "an `external` stage waits `answerWithin` hours, not the pipeline's `timeout`",
        },
        {
          path: "stages.board.secret",
          message:
            "an `external` stage with a `pipeline` needs no `secret`: it runs in the repository's CI/CD",
        },
      ].reverse(),
    );
    expect(
      used(
        { kind: "external", secret: "s", servicenow: { url: "https://a.service-now.com" } },
        true,
      ).errors?.[0]?.message,
    ).toContain("so your organization defines it");
  });
});

describe("nightmill's checks", () => {
  it("are check stages with nightmill's image, which a project may use", () => {
    const config = valid(
      withStages(
        "  build: { agent: developer }\n" +
          "  secrets: { uses: secret-scan, failOn: medium, with: { severity: medium } }\n" +
          "  licences: { uses: licence-check, description: Licences }\n",
      ),
    );
    expect(config.stages.slice(1)).toEqual([
      {
        kind: "check",
        name: "secrets",
        image: "nightmill://secret-scan",
        command: ["nightmill-check"],
        failOn: "medium",
        network: [],
        settings: { severity: "medium" },
      },
      {
        kind: "check",
        name: "licences",
        description: "Licences",
        image: "nightmill://licence-check",
        command: ["nightmill-check"],
        failOn: "high",
        network: [],
        settings: {},
      },
    ]);
  });

  it("run side by side, and bring no agent, image or command of their own", () => {
    const sideBySide = valid(
      `version: 1\nmodels: { default: a/b }\nstages:\n  build: { agent: developer }\n  secrets: { uses: secret-scan }\n  licences: { uses: licence-check }\nedges: ["start -> build", "build -> [secrets, licences]", "[secrets, licences] -> end"]\n`,
    );
    expect(sideBySide.stages.map(({ kind }) => kind)).toEqual(["agent", "check", "check"]);
    const errors = invalid(
      withStages(
        `  build: { agent: developer }\n  secrets: { uses: secret-scan, agent: developer, image: "ghcr.io/a/b@sha256:${"a".repeat(64)}" }\n`,
      ),
    );
    expect(errors.map(({ path, message }) => ({ path, message }))).toEqual([
      {
        path: "stages.secrets.agent",
        message: "`secret-scan` is nightmill's check, with its image: it has no `agent`",
      },
      {
        path: "stages.secrets.image",
        message: "`secret-scan` is nightmill's check, with its image: it has no `image`",
      },
    ]);
  });
});

describe("conditions on stages", () => {
  it("are kept as they are written", () => {
    const when = {
      paths: ["payments/**"],
      any: [{ labels: ["pci"] }, { risk: { atLeast: "medium" } }],
    };
    const config = valid(
      withStages(
        `  build: { agent: developer }\n  look: { kind: review, when: ${JSON.stringify(when)} }\n`,
      ),
    );
    expect(config.stages[1]?.when).toEqual(when);
  });

  it("are only for stages of the pipeline", () => {
    const errors = invalid(
      `version: 1\nmodels: { default: a/b }\nstages:\n  build: { agent: developer }\ntasks:\n  nightly:\n    on: { schedule: "0 3 * * *" }\n    agent: developer\n    prompt: Tidy up.\n    when: { labels: [x] }\n`,
    );
    expect(errors).toContainEqual(
      expect.objectContaining({
        path: "tasks.nightly.when",
        message: "unknown field",
      }),
    );
  });
});

describe("review stages", () => {
  it("are read with the agent, model and prompt they name, or none", () => {
    const config = valid(
      withStages(
        "  build: { agent: developer }\n  look: { kind: review }\n  second: { kind: review, agent: reviewer, model: anthropic/claude-haiku, prompt: repo://review.md, rounds: 2, network: [none] }\n",
      ),
    );
    expect(config.stages[1]).toEqual({
      kind: "review",
      name: "look",
      rounds: 1,
      network: [],
      settings: {},
    });
    expect(config.stages[2]).toEqual({
      kind: "review",
      name: "second",
      agent: "reviewer",
      model: "anthropic/claude-haiku",
      prompt: "repo://review.md",
      rounds: 2,
      network: ["none"],
      settings: {},
    });
  });
});

describe("risk and approval stages", () => {
  it("are read with who approves, and what about", () => {
    const config = valid(
      withStages(
        "  build: { agent: developer }\n  rate: { kind: risk }\n  ok: { kind: approval, approvers: [role:lead], gateKind: architecture, autoApprove: false }\n",
      ),
    );
    expect(config.stages[1]).toEqual({ kind: "risk", name: "rate", network: [], settings: {} });
    expect(config.stages[2]).toEqual({
      kind: "approval",
      name: "ok",
      gate: { mode: "review", approvers: ["role:lead"] },
      gateKind: "architecture",
      autoApprove: false,
      network: [],
      settings: {},
    });
  });
});

describe("protected acceptance tests", () => {
  const header = `models:
  default: anthropic/claude-sonnet
protected: [tests/acceptance/**, factory.yaml]
suites:
  unit: { command: pnpm test }
  acceptance: { command: cd "$NIGHTMILL_REPOS/acceptance" && pnpm test, hidden: true }
`;

  it("marks a stage of hidden suites, and protects paths from agents", () => {
    const config = valid(
      withStages(
        "  implementation: { agent: developer }\n  tests: { suites: [unit] }\n  acceptance: { suites: [acceptance] }\n",
        header,
      ),
    );
    expect(stage(config, "acceptance", "tests").hidden).toBe(true);
    expect(stage(config, "tests", "tests").hidden).toBeUndefined();
    expect(config.protected).toEqual(["tests/acceptance/**", "factory.yaml"]);
    expect(isProtected(config, "tests/acceptance/cart/checkout.test.ts")).toBe(true);
    expect(isProtected(config, "factory.yaml")).toBe(true);
    expect(isProtected(config, "tests/unit/cart.test.ts")).toBe(false);
  });

  it("keeps hidden suites out of stages that run others", () => {
    const [error] = invalid(
      withStages(
        "  implementation: { agent: developer }\n  tests: { suites: [unit, acceptance] }\n",
        header,
      ),
    );
    expect(error).toMatchObject({ path: "stages.tests.suites" });
    expect(error?.message).toContain("put the hidden ones into a stage of their own");
  });
});

describe("JSON Schema for editors", () => {
  const schema = factoryJsonSchema();

  it("is committed as schemas/factory.schema.json (run `pnpm schema:update` after changes)", async () => {
    await expect(`${JSON.stringify(schema, null, 2)}\n`).toMatchFileSnapshot(
      path.join(repoRoot, "schemas/factory.schema.json"),
    );
  });

  const validate = new Ajv2020({ strict: true, allErrors: true }).compile(schema);

  it("accepts the example", () => {
    expect(validate(parseYaml(exampleText)), JSON.stringify(validate.errors)).toBe(true);
  });

  it.each([
    ["an unknown gate", withStages("  build: { agent: developer, gate: automatic }\n")],
    ["a misspelled field", withStages("  build: { agent: developer, aprovers: [role:dev] }\n")],
    ["an invalid stage name", withStages("  Build: { agent: developer }\n")],
    ["a wrong version", "version: 2\nstages:\n  build: { gate: manual }\n"],
  ])("rejects %s, like nightmill does", (_name, text) => {
    expect(parseFactoryYaml(text).ok).toBe(false);
    expect(validate(parseYaml(text))).toBe(false);
  });
});
