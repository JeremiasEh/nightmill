import { describe, expect, it } from "vitest";
import {
  addStage,
  connect,
  draftPicture,
  drawn,
  edgesOf,
  type FlowDraft,
  freeName,
  removeEdge,
  removeStage,
  renameStage,
  setEdge,
  stageWords,
} from "./flow-model.js";

const list: FlowDraft = {
  stages: { build: { agent: "developer" }, tests: { suites: ["unit"] }, merge: { kind: "merge" } },
};

describe("the flow as written", () => {
  it("reads a list of stages as one after the other", () => {
    expect(edgesOf(list).map(({ from, to }) => `${from} -> ${to}`)).toEqual([
      "start -> build",
      "build -> tests",
      "tests -> merge",
      "merge -> end",
    ]);
  });

  it("writes the edges out once one is added, in the short form where it can", () => {
    const flow = connect(list, ["tests"], ["build"], "failed");
    expect(flow.edges).toEqual([
      "start -> build",
      "build -> tests",
      "tests -> merge",
      "merge -> end",
      { from: "tests", to: "build", on: "failed" },
    ]);
    expect(connect(flow, ["tests"], ["build"], "failed")).toEqual(flow);
  });

  it("takes a stage out of its edges, and out of those side by side", () => {
    const flow: FlowDraft = {
      stages: { build: {}, unit: {}, review: {}, merge: {} },
      edges: [
        "start -> build",
        "build -> [unit, review]",
        { from: ["unit", "review"], to: "merge", join: "any" },
        "merge -> end",
      ],
    };
    expect(removeStage(flow, "review").edges).toEqual([
      "start -> build",
      "build -> unit",
      "unit -> merge",
      "merge -> end",
    ]);
    expect(removeStage(flow, "build").edges).toEqual([
      { from: ["unit", "review"], to: "merge", join: "any" },
      "merge -> end",
    ]);
    expect(removeStage(list, "tests")).toEqual({
      stages: { build: { agent: "developer" }, merge: { kind: "merge" } },
    });
  });

  it("renames a stage in its place and in its edges", () => {
    const flow = renameStage(connect(list, ["tests"], ["build"], "failed"), "build", "code");
    expect(Object.keys(flow.stages)).toEqual(["code", "tests", "merge"]);
    expect(flow.edges?.[0]).toBe("start -> code");
    expect(flow.edges?.[4]).toEqual({ from: "tests", to: "code", on: "failed" });
  });

  it("sets and clears an edge's condition", () => {
    const flow = setEdge(list, 1, { when: { labels: ["docs"] } });
    expect(flow.edges?.[1]).toEqual({ from: "build", to: "tests", when: { labels: ["docs"] } });
    expect(setEdge(flow, 1, { when: undefined }).edges?.[1]).toBe("build -> tests");
    expect(removeEdge(flow, 1).edges).toHaveLength(3);
  });

  it("draws stages side by side as one node", () => {
    const { nodes } = drawn({
      stages: { build: {}, unit: {}, review: {} },
      edges: ["start -> build", "build -> [unit, review]", "[unit, review] -> end"],
    });
    expect(nodes.map(({ id }) => id)).toEqual(["start", "build", "[review, unit]", "end"]);
    expect(nodes[2]?.members).toEqual(["unit", "review"]);
    const picture = draftPicture({
      stages: { build: {}, unit: {}, review: {} },
      edges: [
        "start -> build",
        "build -> [unit, review]",
        "[unit, review] -> end",
        { from: "unit", to: "build", on: "failed" },
      ],
    });
    expect(picture.edges.at(-1)).toEqual({ from: "[review, unit]", to: "build", on: "failed" });
  });

  it("finds a name for a new stage, and says what a stage is", () => {
    expect(freeName(list, "review")).toBe("review");
    expect(freeName(list, "tests")).toBe("tests-2");
    expect(freeName(addStage(list, "tests-2", {}), "tests")).toBe("tests-3");
    expect(freeName(list, "end")).toBe("end-2");
    expect(stageWords({ uses: "org://pci" })).toEqual({ kind: "library", detail: "org://pci" });
    expect(stageWords({ uses: "secret-scan" })).toEqual({ kind: "check", detail: "secret-scan" });
    expect(stageWords({ agent: "reviewer", verifies: true })).toEqual({
      kind: "agent",
      detail: "reviewer, verifies",
    });
    expect(stageWords({ suites: ["unit", "e2e"] })).toEqual({ kind: "tests", detail: "unit, e2e" });
  });
});
