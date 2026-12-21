import { describe, expect, it } from "vitest";
import { gateKindOf } from "./config.js";
import { formatFactoryError, parseFactoryYaml } from "./parse.js";

const parse = (stages: string) =>
  parseFactoryYaml(`version: 1\nmodels:\n  default: anthropic/claude-sonnet\nstages:\n${stages}`);

const kinds = (stages: string) => {
  const result = parseFactoryYaml(
    `version: 1\nmodels:\n  default: anthropic/claude-sonnet\nstages:\n${stages}`,
  );
  if (!result.ok) throw new Error(result.errors.map((e) => formatFactoryError(e)).join("\n"));
  return Object.fromEntries(result.config.stages.map((stage) => [stage.name, gateKindOf(stage)]));
};

describe("what a gate decides about", () => {
  it("follows from what the stage does", () => {
    expect(
      kinds(
        [
          "  story: { agent: developer, delivers: docs/stories/<ticket>.md }",
          "  architecture: { agent: developer, delivers: [architecture/, docs/adr/<ticket>.md] }",
          "  implementation: { agent: developer }",
          "  checks: { suites: [unit] }",
          "  verify: { agent: developer, verifies: true }",
          "  signoff: { gate: manual }",
          "  deploy: { environments: { staging: {} } }",
          "",
        ].join("\n"),
      ),
    ).toEqual({
      story: "requirements",
      architecture: "architecture",
      implementation: "code",
      checks: "verification",
      verify: "verification",
      signoff: "code",
      deploy: "deploy",
    });
  });

  it("can be named where the stage cannot change code", () => {
    expect(
      kinds(
        [
          "  design: { agent: developer, delivers: docs/design/, gateKind: architecture }",
          "  signoff: { gate: manual, gateKind: verification }",
          "",
        ].join("\n"),
      ),
    ).toEqual({ design: "architecture", signoff: "verification" });
  });

  it("is code for a stage that delivers more than documents", () => {
    expect(
      kinds(
        [
          "  generated: { agent: developer, delivers: [src/generated/] }",
          "  mixed: { agent: developer, delivers: [docs/x.md, openapi.yaml] }",
          "  notes: { agent: developer, delivers: [NOTES.txt, design.c4] }",
          "",
        ].join("\n"),
      ),
    ).toEqual({ generated: "code", mixed: "code", notes: "requirements" });
  });

  it("stays code for a stage that may change code, whatever factory.yaml says", () => {
    for (const stage of [
      "  build: { agent: developer, delivers: src/, gateKind: requirements }",
      "  build: { agent: developer, gateKind: requirements }",
      "  build: { agent: developer, delivers: docs/, gateKind: code }",
      "  verify: { agent: developer, verifies: true, gateKind: requirements }",
      "  checks: { suites: [unit], gateKind: requirements }",
    ]) {
      const result = parse(`${stage}\n`);
      expect(result.ok, stage).toBe(false);
      if (!result.ok)
        expect(result.errors.map(({ path }) => path).join(" "), stage).toContain("gateKind");
    }
  });
});
