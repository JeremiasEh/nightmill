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
