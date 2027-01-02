import { describe, expect, it } from "vitest";
import { flowChanges, lineDiff } from "./flow-diff.js";

describe("what changed in a flow", () => {
  it("says it in words: stages and ways", () => {
    const changes = flowChanges(
      { stages: { build: { agent: "developer" }, tests: { suites: ["unit"] } } },
      {
        stages: {
          build: { agent: "coder" },
          tests: { suites: ["unit"] },
          merge: { kind: "merge" },
        },
        edges: [
          "start -> build",
          "build -> tests",
          { from: "tests", to: "merge", when: { labels: ["ok"] } },
          "merge -> end",
          { from: "tests", to: "build", on: "failed" },
        ],
      },
    );
    expect(changes.added).toEqual(["merge"]);
    expect(changes.removed).toEqual([]);
    expect(changes.changed).toEqual(["build"]);
    expect(changes.waysAdded).toEqual([
      "tests on to merge if label ok",
      "merge on to end",
      "tests back to build",
    ]);
    expect(changes.waysRemoved).toEqual(["tests on to end"]);
  });

  it("goes line by line", () => {
    expect(lineDiff(["a", "b", "c"], ["a", "x", "c", "d"])).toEqual([
      { kind: "same", text: "a" },
      { kind: "added", text: "x" },
      { kind: "removed", text: "b" },
      { kind: "same", text: "c" },
      { kind: "added", text: "d" },
    ]);
  });
});
