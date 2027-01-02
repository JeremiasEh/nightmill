import { describe, expect, it } from "vitest";
import type { FactoryConfig } from "./config.js";
import { parseFactoryYaml } from "./parse.js";

function parse(text: string, minimum: Parameters<typeof parseFactoryYaml>[1]): FactoryConfig {
  const result = parseFactoryYaml(text, minimum);
  if (!result.ok) throw new Error(JSON.stringify(result.errors));
  return result.config;
}

const PIPELINE = `
version: 1
models: { default: anthropic/claude-opus-5-5 }
risk: { autoApprove: medium, autoMerge: true }
stages:
  implementation: { agent: developer, prompt: repo://u.md, gate: auto }
  tests: { suites: [unit], gate: auto }
  deploy: { environments: { staging: { gate: auto }, production: { gate: review } } }
tasks:
  updates: { on: { schedule: "0 6 * * 1" }, agent: developer, prompt: repo://u.md, gate: auto }
`;

describe("the organization's minimum gates", () => {
  it("raise auto gates, and cap what a project does by itself", () => {
    const config = parse(PIPELINE, {
      minimum: { gate: "review", autoApprove: "low", autoMerge: false },
    });
    const gates = config.stages.flatMap((stage) => {
      if (stage.kind === "deploy") return stage.environments.map(({ gate }) => gate.mode);
      return "gate" in stage ? [stage.gate.mode] : [];
    });
    expect(gates).toEqual(["review", "review", "review", "review"]);
    expect(config.tasks[0]?.stage).toMatchObject({ gate: { mode: "review" } });
    expect(config.risk).toMatchObject({ autoApprove: "low", autoMerge: false });
    expect(config.limited).toEqual([
      "implementation: the gate `auto` counts as `review`",
      "tests: the gate `auto` counts as `review`",
      "deploy.staging: the gate `auto` counts as `review`",
      "tasks.updates: the gate `auto` counts as `review`",
      "risk: approves up to `low` risk by itself, not `medium`",
      "risk: does not merge by itself",
    ]);
  });

  it("never loosen anything", () => {
    const strict = parse(
      PIPELINE.replace("autoApprove: medium, autoMerge: true", "autoApprove: none"),
      {
        minimum: { autoApprove: "medium" },
      },
    );
    expect(strict.risk?.autoApprove).toBe("none");
    expect(strict.limited).toBeUndefined();
    expect(parse(PIPELINE, {})).not.toHaveProperty("limited");
  });

  it("apply to the company's risk defaults as well", () => {
    const text = PIPELINE.replace("risk: { autoApprove: medium, autoMerge: true }\n", "");
    const config = parse(text, {
      risk: { autoApprove: "medium", autoMerge: true },
      minimum: { autoApprove: "low" },
    });
    expect(config.risk).toMatchObject({ autoApprove: "low", autoMerge: true });
  });
});

describe("the organization's fixed agents", () => {
  // Under fixed agents, the models are the company's.
  const OWN = PIPELINE.replace("models: { default: anthropic/claude-opus-5-5 }\n", "");
  const company = { default: "anthropic/claude-opus-5-5", fast: "anthropic/claude-haiku-5-5" };

  it("refuse a model of a stage's, a task's or a review's own, and let agents choose", () => {
    const result = parseFactoryYaml(
      `${OWN}  notes:
    on: { schedule: "0 3 * * *" }
    agent: developer
    model: fast
    prompt: repo://n.md
`.replace(
        "implementation: { agent: developer, prompt: repo://u.md, gate: auto }",
        "implementation: { agent: developer, model: anthropic/claude-haiku-5-5, prompt: repo://u.md, gate: auto, agentReview: { agent: reviewer, model: fast } }",
      ),
      { minimum: { fixedAgents: true }, models: company },
    );
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.errors.map(({ path, line }) => [path, line])).toEqual([
      ["stages.implementation.model", 5],
      ["stages.implementation.agentReview.model", 5],
      ["tasks.notes.model", 13],
    ]);
    expect(result.errors[0]?.message).toContain("sets the model through the agent");
    // The risk rating too.
    const rated = parseFactoryYaml(
      OWN.replace(
        "risk: { autoApprove: medium, autoMerge: true }",
        "risk: { autoApprove: medium, autoMerge: true, assess: { agent: developer, model: fast } }",
      ),
      { minimum: { fixedAgents: true }, models: company },
    );
    expect(rated.ok ? [] : rated.errors.map(({ path }) => path)).toEqual(["risk.assess.model"]);
    // Without a model of their own, the agent's counts, else the company's default.
    const config = parse(OWN, {
      minimum: { fixedAgents: true },
      models: company,
      agentModels: { developer: "fast" },
    });
    expect(config.stages[0]).toMatchObject({ model: "anthropic/claude-haiku-5-5" });
    expect(parse(OWN, { minimum: { fixedAgents: true }, models: company }).stages[0]).toMatchObject(
      { model: "anthropic/claude-opus-5-5" },
    );
  });

  it("refuse the project's own models, which would change what the agents run", () => {
    // Such as `fast`, which an agent's model names, or the default.
    const result = parseFactoryYaml(PIPELINE, {
      minimum: { fixedAgents: true },
      models: company,
      agentModels: { developer: "fast" },
    });
    expect(result.ok ? [] : result.errors.map(({ path, line }) => [path, line])).toEqual([
      ["models", 3],
    ]);
    expect(result.ok ? "" : result.errors[0]?.message).toContain("Policies → Models");
    // Without the lock, a project's own aliases count, as before.
    expect(parse(PIPELINE, { models: company }).models.default).toBe("anthropic/claude-opus-5-5");
  });
});

describe("the organization's required checks", () => {
  const CODE = `
version: 1
models: { default: anthropic/claude-opus-5-5 }
suites: { unit: { command: pnpm test }, org-secrets: { command: "true" } }
stages:
  implementation: { agent: developer, gate: auto }
  tests: { suites: [unit], gate: auto }
`;

  it("run in a stage of their own right after the last stage that changes code", () => {
    const config = parse(CODE, {
      minimum: {
        stages: ["security-review"],
        suites: {
          secrets: { command: "gitleaks detect", network: [] },
          licences: { command: "license-check", network: ["npm"] },
        },
      },
    });
    expect(config.stages.map(({ name }) => name)).toEqual([
      "implementation",
      "required-checks",
      "security-review",
      "tests",
    ]);
    const checks = config.stages[1];
    expect(checks).toMatchObject({
      kind: "tests",
      required: true,
      suites: ["org-licences", "org-secrets"],
      gate: { mode: "auto" },
      run: { network: ["npm"] },
    });
    expect(checks?.kind === "tests" && checks.run?.command).toContain("gitleaks detect");
    // The project's suite by that name gives way to the organization's.
    expect(config.suites["org-secrets"]).toMatchObject({
      command: "gitleaks detect",
      required: true,
    });
    expect(config.limited).toContain(
      "suites: `org-secrets` is the organization's required check, not the project's",
    );
    expect(config.limited).toContain(
      "stages: `required-checks` added after `implementation`, because the organization requires `org-licences`, `org-secrets`",
    );
  });

  it("wait for a human where the minimum raises gates, and are left out without code", () => {
    const suites = { secrets: { command: "gitleaks detect", network: [] } };
    const raised = parse(CODE, { minimum: { gate: "review", suites } });
    expect(raised.stages[1]).toMatchObject({ name: "required-checks", gate: { mode: "review" } });
    const plan = parse(
      `version: 1\nmodels: { default: a/b }\nstages:\n  plan: { agent: planner, delivers: [docs/plan.md] }\n`,
      { minimum: { suites } },
    );
    expect(plan.stages).toHaveLength(1);
    expect(plan.limited).toEqual([
      "stages: no stage changes code, so the organization's required checks are left out",
    ]);
  });
});

describe("the organization's required nightmill checks", () => {
  const CODE = `
version: 1
models: { default: anthropic/claude-opus-5-5 }
stages:
  implementation: { agent: developer, gate: auto }
  licences: { uses: licence-check, failOn: medium }
`;

  it("are added where the pipeline lacks them, and kept where it has them", () => {
    const config = parse(CODE, { minimum: { stages: ["secret-scan", "licence-check"] } });
    expect(config.stages.map(({ name }) => name)).toEqual([
      "implementation",
      "secret-scan",
      "licences",
    ]);
    expect(config.stages[1]).toEqual({
      name: "secret-scan",
      kind: "check",
      image: "nightmill://secret-scan",
      command: ["nightmill-check"],
      failOn: "high",
      network: [],
      settings: {},
    });
    expect(config.stages[2]).toMatchObject({ kind: "check", failOn: "medium" });
    expect(config.limited).toEqual([
      "stages: `secret-scan` added after `implementation`, because the organization requires it",
    ]);
  });

  it("are added beside one of the project's that lets more through", () => {
    const config = parse(
      CODE.replace(
        "{ uses: licence-check, failOn: medium }",
        "{ uses: licence-check, with: { deny: [] } }",
      ),
      { minimum: { stages: ["licence-check"] } },
    );
    expect(config.stages.map(({ name }) => name)).toEqual([
      "implementation",
      "licence-check",
      "licences",
    ]);
  });
});

describe("the organization's required library stages", () => {
  const HEAD = "version: 1\nmodels: { default: anthropic/claude-opus-5-5 }\n";
  const stages = {
    pci: { kind: "review", prompt: "repo://pci.md" },
    scan: { agent: "scanner", verifies: true },
  };
  const defaults = { stages, minimum: { library: ["pci", "scan"] } };

  it("are added after the last stage that changes code, read as the project would write them", () => {
    const config = parse(
      `${HEAD}stages:\n  build: { agent: developer }\n  docs: { kind: notify, to: [team] }\n`,
      defaults,
    );
    expect(config.stages.map(({ name }) => name)).toEqual(["build", "pci", "scan", "docs"]);
    expect(config.stages[1]).toMatchObject({ kind: "review", from: "org://pci" });
    expect(config.limited).toContain(
      "stages: `pci` (org://pci) added after `build`, because the organization requires it",
    );
  });

  it("are not added again where the project has them, and only in a pipeline that changes code", () => {
    const own = parse(
      `${HEAD}stages:\n  build: { agent: developer }\n  check: { uses: org://pci }\n  scan: { agent: other, verifies: true }\n`,
      defaults,
    );
    // Its own `scan` is not the library's: the library's comes as `scan-2`.
    expect(own.stages.map(({ name }) => name)).toEqual(["build", "scan-2", "check", "scan"]);
    const none = parse(`${HEAD}stages:\n  wait: { gate: manual }\n`, defaults);
    expect(none.stages.map(({ name }) => name)).toEqual(["wait"]);
    expect(none.limited?.at(-1)).toMatch(/^stages: no stage changes code, so `org:\/\/pci`/);
  });

  it("are led through by edges, which may not lead around them", () => {
    const config = parse(
      `${HEAD}stages:\n  build: { agent: developer }\n  merge: { kind: merge }\nedges: [build -> merge]\n`,
      { stages, minimum: { library: ["pci"] } },
    );
    expect(config.edges).toContainEqual(expect.objectContaining({ from: "build", to: "pci" }));
    expect(config.edges).toContainEqual(expect.objectContaining({ from: "pci", to: "merge" }));
  });

  it("may be a stage pack's, which runs under its own name", () => {
    const config = parse(`${HEAD}stages:\n  build: { agent: developer }\n`, {
      stages: { "acme/pci": stages.pci },
      minimum: { library: ["acme/pci"] },
    });
    expect(config.stages.map(({ name }) => name)).toEqual(["build", "pci"]);
    expect(config.stages[1]).toMatchObject({ kind: "review", from: "org://acme/pci" });
  });

  it("name the requirement when it cannot be read", () => {
    const result = parseFactoryYaml(`${HEAD}stages:\n  build: { agent: developer }\n`, {
      stages: {},
      minimum: { library: ["gone"] },
    });
    expect(result.ok ? [] : result.errors.map(({ message }) => message)).toEqual([
      expect.stringMatching(/^the organization requires org:\/\/gone: /),
    ]);
  });
});
