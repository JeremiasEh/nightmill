import { describe, expect, it } from "vitest";
import { BUILTIN_STAGE_NAMES } from "./builtin-stages.js";
import { gateKindOf } from "./config.js";
import { parseFactoryYaml } from "./parse.js";

const HEAD =
  "version: 1\nmodels: { default: anthropic/claude-opus-5-5, fast: anthropic/claude-haiku-5-5 }\n";

function parse(text: string, defaults?: Parameters<typeof parseFactoryYaml>[1]) {
  const result = parseFactoryYaml(HEAD + text, defaults);
  if (!result.ok) throw new Error(JSON.stringify(result.errors));
  return result.config;
}

function errors(text: string): string[] {
  const result = parseFactoryYaml(HEAD + text);
  return result.ok ? [] : result.errors.map(({ path, message }) => `${path}: ${message}`);
}

describe("nightmill's built-in stages", () => {
  it("are stages that check earlier work for one concern", () => {
    const config = parse(`
stages:
  implementation: { agent: developer, gate: review }
  security: { agent: developer, model: fast, uses: security-review, gate: auto }
`);
    const security = config.stages[1];
    expect(security).toMatchObject({
      name: "security",
      kind: "agent",
      model: "anthropic/claude-haiku-5-5",
      verifies: true,
      uses: "security-review",
      gate: { mode: "auto" },
    });
    expect(security && gateKindOf(security)).toBe("verification");
    expect(BUILTIN_STAGE_NAMES).toContain("migration-review");
  });

  it("take no instructions of their own, and only in the pipeline", () => {
    expect(
      errors(`
stages:
  implementation: { agent: developer }
  security: { agent: developer, uses: security-review, prompt: repo://p.md, verifies: true, delivers: docs/x.md }
  docs: { uses: docs-review, gate: manual }
tasks:
  weekly: { on: { schedule: "0 6 * * 1" }, agent: developer, uses: security-review }
`),
    ).toEqual(
      expect.arrayContaining([
        "stages.security.prompt: a stage that `uses` a built-in stage has no `prompt`",
        "stages.security.verifies: a stage that `uses` a built-in stage has no `verifies`",
        "stages.security.delivers: a stage that `uses` has no `delivers`",
        "stages.docs.uses: `uses` needs an `agent`",
        "tasks.weekly.uses: unknown field",
      ]),
    );
  });

  it("count as the required one only where no condition can leave them out", () => {
    const config = parse(
      `
stages:
  implementation: { agent: developer }
  security: { agent: developer, uses: security-review, when: { labels: [never] } }
`,
      { minimum: { stages: ["security-review"] } },
    );
    expect(config.stages.map(({ name }) => name)).toEqual([
      "implementation",
      "security-review",
      "security",
    ]);
  });

  it("are only those nightmill has", () => {
    expect(errors("stages:\n  other: { agent: developer, uses: style-review }\n")).toEqual([
      expect.stringMatching(/^stages\.other\.uses: .*security-review/),
    ]);
  });

  it("are added where the organization requires them and the pipeline has none", () => {
    const config = parse(
      `
stages:
  story: { agent: developer, delivers: docs/stories/<ticket>.md }
  implementation: { agent: developer, model: fast, gate: review }
  security-review: { agent: developer, uses: docs-review }
  tests: { suites: [unit] }
suites:
  unit: { command: npm test }
`,
      { minimum: { stages: ["security-review", "docs-review"], gate: "review" } },
    );
    expect(config.stages.map(({ name }) => name)).toEqual([
      "story",
      "implementation",
      "security-review-2",
      "security-review",
      "tests",
    ]);
    // With the agent and model of the stage that changes code; its `auto` gate is raised.
    expect(config.stages[2]).toMatchObject({
      kind: "agent",
      agent: "developer",
      model: "anthropic/claude-haiku-5-5",
      uses: "security-review",
      verifies: true,
      gate: { mode: "review" },
    });
    expect(config.limited).toEqual([
      "stages: `security-review-2` added after `implementation`, because the organization requires it",
      "security-review-2: the gate `auto` counts as `review`",
    ]);
  });

  it("count only after the last stage that changes code, where they see all of it", () => {
    const config = parse(
      `
stages:
  early: { agent: developer, uses: security-review }
  implementation: { agent: developer }
`,
      { minimum: { stages: ["security-review"] } },
    );
    expect(config.stages.map(({ name }) => name)).toEqual([
      "early",
      "implementation",
      "security-review",
    ]);
  });

  it("are left out of a pipeline in which no stage changes code, and say so", () => {
    const config = parse("stages:\n  story: { agent: developer, delivers: docs/story.md }\n", {
      minimum: { stages: ["security-review"] },
    });
    expect(config.stages.map(({ name }) => name)).toEqual(["story"]);
    expect(config.limited).toEqual([
      "stages: no stage changes code, so `security-review` is left out",
    ]);
  });
});
