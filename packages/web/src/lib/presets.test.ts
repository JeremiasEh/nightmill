import { describe, expect, it } from "vitest";
import type { PipelineView } from "./api.js";
import { presetOf } from "./presets.js";

const stage = (name: string, gate: PipelineView["stages"][number]["gate"]) => ({
  name,
  kind: "agent" as const,
  gate,
  approvers: [],
  gateKind: "code" as const,
  from: null,
  agent: "developer",
  model: null,
  environments: [],
});
const pipeline = (over: Partial<PipelineView>): PipelineView => ({
  stages: [stage("implement", "review"), stage("sign-off", "manual")],
  autoApprove: null,
  autoMerge: false,
  pullRequest: { failedChecks: false, comments: false },
  tasks: [],
  flow: null,
  flowRules: [],
  picture: { nodes: [], edges: [] },
  readinessTask: false,
  limited: [],
  ...over,
});

describe("ways of working", () => {
  it("names the way a pipeline follows, with manual stages left as they are", () => {
    expect(presetOf(pipeline({}))).toBe("none");
    expect(presetOf(pipeline({ autoApprove: "low", autoMerge: true }))).toBe("low");
    expect(presetOf(pipeline({ autoApprove: "medium", autoMerge: true }))).toBe("medium");
  });

  it("names none where the settings are the project's own", () => {
    expect(presetOf(pipeline({ autoApprove: "low", autoMerge: false }))).toBeUndefined();
    expect(presetOf(pipeline({ stages: [stage("implement", "auto")] }))).toBeUndefined();
  });
});
