import { describe, expect, it } from "vitest";
import { BUILTIN_FLOWS } from "./builtin-flows.js";
import { chooseFlow, type FlowPolicy, pipelineFor } from "./config.js";
import { parseFactoryYaml } from "./parse.js";

const HEAD = "version: 1\nmodels: { default: anthropic/claude-opus-5-5 }\n";
const flows = {
  standard: {
    versions: [
      { version: 1, stages: { build: { agent: "developer" }, review: { gate: "manual" } } },
      {
        version: 2,
        stages: {
          spec: { agent: "writer" },
          build: { agent: "developer" },
          review: { gate: "manual" },
        },
      },
    ],
  },
  bugfix: {
    versions: [{ version: 1, stages: { fix: { agent: "developer" }, check: { gate: "manual" } } }],
  },
  empty: { versions: [] },
};
const parse = (yaml: string, library: Record<string, unknown> | null = flows) =>
  parseFactoryYaml(HEAD + yaml, library === null ? {} : { flows: library as typeof flows });
const errors = (yaml: string, library: Record<string, unknown> | null = flows) => {
  const result = parse(yaml, library);
  return result.ok ? [] : result.errors.map(({ path, message }) => `${path}: ${message}`);
};

describe("flows", () => {
  it("give the project the pipeline of the latest version, or of the one it pins", () => {
    const latest = parse("flows: { default: org://standard }\n");
    if (!latest.ok) throw new Error(JSON.stringify(latest.errors));
    expect(latest.config.stages.map(({ name }) => name)).toEqual(["spec", "build", "review"]);
    expect(latest.config.flowRef).toBe("org://standard@2");
    const pinned = parse("flows: { default: org://standard@1 }\n");
    expect(pinned.ok && pinned.config.stages.map(({ name }) => name)).toEqual(["build", "review"]);
  });

  it("choose a ticket's flow by its labels, with the project's own stages as one of them", () => {
    const result = parse(`stages:
  hotfix: { agent: developer }
flows:
  default: org://standard
  rules:
    - { when: { labels: [bug] }, flow: org://bugfix }
    - { when: { labels: [urgent] }, flow: own }
`);
    if (!result.ok) throw new Error(JSON.stringify(result.errors));
    const { config } = result;
    expect(chooseFlow(config, ["Bug"])).toBe("org://bugfix@1");
    expect(chooseFlow(config, ["urgent"])).toBe("own");
    expect(chooseFlow(config, ["feature"])).toBeUndefined();
    expect(pipelineFor(config, undefined)).toBe(config);
    expect(pipelineFor(config, "org://bugfix@1")?.stages.map(({ name }) => name)).toEqual([
      "fix",
      "check",
    ]);
    expect(pipelineFor(config, "own")?.stages.map(({ name }) => name)).toEqual(["hotfix"]);
    expect(pipelineFor(config, "org://gone@1")).toBeUndefined();
  });

  it("are checked where they are used, and named in what is wrong", () => {
    expect(errors("flows: { default: org://nope }\n")).toEqual([
      "flows.default: your organization has no flow `nope`",
    ]);
    expect(errors("flows: { default: org://standard@7 }\n")).toEqual([
      "flows.default: the flow `standard` has no version 7",
    ]);
    expect(errors("flows: { default: org://empty }\n")).toEqual([
      "flows.default: the flow `empty` has no published version yet",
    ]);
    expect(errors("flows: { default: org://standard }\n", null)).toEqual([
      "flows.default: your organization's flows are not known here",
    ]);
    expect(errors("flows: { default: own }\n")).toEqual([
      "flows.default: `own` is the project's `stages`, and it has none",
    ]);
    expect(
      errors(
        "flows: { default: org://bugfix, rules: [{ when: { paths: [a] }, flow: own }] }\nstages: { a: { gate: manual } }\n",
      ),
    ).toEqual([
      "flows.rules.0.when: a flow is chosen as the ticket starts, by its labels: what it changes and its risk are not known then",
    ]);
    const broken = {
      ...flows,
      bugfix: {
        versions: [{ version: 1, stages: { fix: { agent: "developer", colour: "red" } } }],
      },
    };
    expect(errors("flows: { default: org://bugfix }\n", broken)).toEqual([
      "flows: org://bugfix@1: stages.fix.colour: unknown field",
    ]);
  });

  describe("of nightmill's", () => {
    for (const [name, flow] of Object.entries(BUILTIN_FLOWS)) {
      for (const { version } of flow.versions) {
        it(`${name}@${version} reads, done by the project's agent`, () => {
          const result = parse(
            `flows: { default: nightmill://${name}@${version}, agent: coder }\n`,
          );
          if (!result.ok) throw new Error(JSON.stringify(result.errors));
          expect(result.config.flowRef).toBe(`nightmill://${name}@${version}`);
          for (const stage of result.config.stages) {
            if ("agent" in stage && stage.agent !== undefined) expect(stage.agent).toBe("coder");
          }
        });
      }
    }

    it("take the instance's first agent where the project names none", () => {
      const result = parseFactoryYaml(`${HEAD}flows: { default: nightmill://story }\n`, {
        flowAgent: "developer",
      });
      if (!result.ok) throw new Error(JSON.stringify(result.errors));
      expect(result.config.stages[0]).toMatchObject({
        name: "story",
        agent: "developer",
        prompt: "nightmill://story",
      });
      expect(errors("flows: { default: nightmill://quick }\n")).toEqual([
        "flows: name the agent that does the work of nightmill's flows: `flows.agent`",
      ]);
      expect(errors("flows: { default: nightmill://nope, agent: a }\n")[0]).toMatch(
        /^flows.default: nightmill has no flow `nope`: it has quick, story/,
      );
    });

    it("lend their prompts to a project's own stages", () => {
      expect(parse("stages: { s: { agent: a, prompt: nightmill://story } }\n").ok).toBe(true);
      expect(errors("stages: { s: { agent: a, prompt: nightmill://other } }\n")[0]).toMatch(
        /^stages.s.prompt: must be `repo:\/\/<path>`, or one of nightmill's prompts/,
      );
    });
  });

  describe("under the organization's policy", () => {
    const under = (yaml: string, flowPolicy: FlowPolicy) =>
      parseFactoryYaml(HEAD + yaml, { flows, flowPolicy, flowAgent: "developer" });
    const refused = (yaml: string, flowPolicy: FlowPolicy) => {
      const result = under(yaml, flowPolicy);
      return result.ok ? [] : result.errors.map(({ path, message }) => `${path}: ${message}`);
    };

    it("gives every ticket the flow it enforces, and lets the project name none", () => {
      const policy: FlowPolicy = {
        mode: "enforced",
        flow: "org://standard@1",
        rules: [{ labels: ["bug"], flow: "nightmill://quick" }],
      };
      const result = under("flows: { agent: coder }\n", policy);
      if (!result.ok) throw new Error(JSON.stringify(result.errors));
      expect(result.config.flowRef).toBe("org://standard@1");
      expect(chooseFlow(result.config, ["bug"])).toBe("nightmill://quick@1");
      expect(pipelineFor(result.config, "nightmill://quick@1")?.stages[0]).toMatchObject({
        agent: "coder",
      });
      expect(result.config.limited?.at(-1)).toMatch(/^flows: your organization sets the flow/);
      expect(under("", policy).ok).toBe(true);
      expect(
        refused("stages: { a: { agent: x } }\nflows: { default: org://bugfix }\n", policy),
      ).toEqual([
        "stages: your organization sets the flow of this project's tickets (Policies → Flows): leave it out",
        "flows.default: your organization sets the flow of this project's tickets (Policies → Flows): leave it out",
      ]);
    });

    it("lets the project choose only among the flows it offers", () => {
      const policy: FlowPolicy = {
        mode: "choose",
        offer: ["org://standard", "nightmill://quick@1"],
      };
      expect(under("flows: { default: org://standard@1 }\n", policy).ok).toBe(true);
      expect(under("flows: { default: nightmill://quick@1 }\n", policy).ok).toBe(true);
      expect(refused("stages: { a: { agent: x } }\n", policy)).toEqual([
        "stages: your organization offers flows to choose from, not stages of the project's own: org://standard, nightmill://quick@1",
      ]);
      expect(
        refused(
          "flows: { default: org://standard, rules: [{ when: { labels: [bug] }, flow: org://bugfix }] }\n",
          policy,
        ),
      ).toEqual([
        "flows.rules.0.flow: your organization does not offer org://bugfix: choose one of org://standard, nightmill://quick@1",
      ]);
    });
  });
});
