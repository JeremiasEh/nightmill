import { parseFactoryYaml } from "@nightmill/core";
import { describe, expect, it } from "vitest";
import { parse as parseFactoryYamlRaw } from "yaml";
import { editFactory, FactoryEditError } from "./factory-edit.js";

const FILE = `# How nightmill works here.
version: 1
models: { default: anthropic/claude-sonnet-5-5 }
risk:
  autoApprove: low # high risk always waits
stages:
  story: # a human reads it first
    agent: developer
    delivers: docs/stories/<ticket>.md
  implementation: { agent: developer, model: anthropic/claude-opus-5-5, gate: auto }
  deploy:
    environments:
      staging: { gate: auto }
      production: { gate: manual }
`;

describe("changing factory.yaml for a pull request", () => {
  it("changes gates, models and risk, and keeps the rest as written", () => {
    const { text, changes } = editFactory(FILE, {
      stages: {
        story: { gate: "auto" },
        implementation: { gate: "review", model: null },
        deploy: { environments: { staging: "review" } },
      },
      risk: { autoApprove: "medium", autoMerge: true },
    });
    expect(changes).toEqual([
      "story: gate auto",
      "implementation: gate review",
      "implementation: the project's default model",
      "deploy, staging: gate review",
      "approves by itself up to: medium",
      "merges by itself",
    ]);
    expect(text).toContain("# How nightmill works here.");
    expect(text).toContain("autoApprove: medium # high risk always waits");
    // Comments stay, also where yaml moves them to their own line.
    expect(text).toContain("# a human reads it first");
    expect(text).toContain("implementation: { agent: developer, gate: review }");
    expect(text).toContain("production: { gate: manual }");
    expect(parseFactoryYaml(text)).toMatchObject({ ok: true });
  });

  it("adds what to follow on the pull request, as a section of its own", () => {
    const { text, changes } = editFactory(FILE, {
      pullRequest: { failedChecks: true, comments: false },
    });
    expect(changes).toEqual([
      "failed checks send the work back",
      "comments do not send the work back",
    ]);
    expect(parseFactoryYaml(text)).toMatchObject({
      ok: true,
      config: { pullRequest: { failedChecks: true } },
    });
  });

  it("changes nothing where nothing differs", () => {
    expect(editFactory(FILE, { stages: { implementation: { gate: "auto" } } })).toEqual({
      text: FILE,
      changes: [],
    });
  });

  it("refuses what the file does not have", () => {
    expect(() => editFactory(FILE, { stages: { review: { gate: "auto" } } })).toThrow(
      "factory.yaml has no stage review of its own to change",
    );
    const linked = "version: 1\nflows: { default: nightmill://quick, agent: developer }\n";
    expect(() => editFactory(linked, { stages: { implementation: { gate: "auto" } } })).toThrow(
      /^implementation is a stage of the flow `flows` names/,
    );
    expect(() => editFactory(FILE, { stages: { deploy: { gate: "auto" } } })).toThrow(
      /environments have the gates/,
    );
    expect(() => editFactory(FILE, { stages: { deploy: { model: "x/y" } } })).toThrow(
      "deploy has no agent, so no model",
    );
    expect(() =>
      editFactory(FILE, { stages: { deploy: { environments: { qa: "auto" } } } }),
    ).toThrow("deploy has no environment qa");
    expect(() => editFactory("stages: [", {})).toThrow(FactoryEditError);
  });

  it("writes the project's own flow as a whole, and says what changed", () => {
    const stages = {
      story: { agent: "developer", delivers: "docs/stories/<ticket>.md" },
      implementation: { agent: "developer", model: "anthropic/claude-opus-5-5", gate: "auto" },
      tests: { suites: ["unit"] },
    };
    const { text, changes } = editFactory(FILE, {
      flow: {
        stages,
        edges: [
          "start -> story",
          "story -> implementation",
          "implementation -> tests",
          "tests -> end",
          { from: "tests", to: "implementation", on: "failed" },
        ],
      },
    });
    expect(changes).toEqual([
      "stage tests added",
      "stage deploy removed",
      "the ways between the stages changed",
    ]);
    expect(text).toContain("# How nightmill works here.");
    expect(text).toContain("autoApprove: low # high risk always waits");
    const parsed = parseFactoryYaml(text);
    if (!parsed.ok) throw new Error(JSON.stringify(parsed.errors));
    expect(parsed.config.stages.map(({ name }) => name)).toEqual([
      "story",
      "implementation",
      "tests",
    ]);
    // The same flow changes nothing; without edges, they go.
    const { edges } = parseFactoryYamlRaw(text) as { edges: unknown[] };
    expect(editFactory(text, { flow: { stages, edges } }).changes).toEqual([]);
    expect(editFactory(text, { flow: { stages } }).changes).toEqual([
      "no edges: the stages run in the order they are listed",
    ]);
    expect(() => editFactory("flows: { default: org://standard }\n", { flow: { stages } })).toThrow(
      "the project takes the flow org://standard",
    );
  });
});
