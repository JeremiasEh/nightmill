import { describe, expect, it } from "vitest";
import { layout } from "./picture.js";

describe("the picture of a flow", () => {
  it("leads the ways of a stage side by side with others from its box, and marks the way a ticket went", () => {
    const stage = (name: string) => ({ name, kind: "agent" as const, detail: "" });
    const { edges } = layout(
      {
        nodes: [
          { id: "@start", type: "start" },
          { id: "build", type: "stage", stage: stage("build") },
          { id: "checks", type: "group", join: "all", members: [stage("tests"), stage("review")] },
          { id: "@end", type: "end" },
        ],
        edges: [
          { from: "@start", to: "build", on: "passed" },
          { from: "build", to: "checks", on: "passed" },
          { from: "checks", to: "@end", on: "passed" },
          { from: "tests", to: "build", on: "failed" },
        ],
      },
      new Set(),
      undefined,
      {
        build: { state: "done", status: "Passed" },
        tests: { state: "working", status: "Running" },
        review: { state: "next", status: "Next" },
      },
    );
    expect(edges.map(({ source, target }) => `${source} -> ${target}`)).toEqual([
      "@start -> build",
      "build -> checks",
      "checks -> @end",
      "checks -> build",
    ]);
    const colors = edges.map((edge) => (edge.style as { stroke?: string } | undefined)?.stroke);
    expect(colors.slice(0, 3)).toEqual([
      "var(--success)",
      "var(--success)",
      "var(--muted-foreground)",
    ]);
  });
});
