import { describe, expect, it } from "vitest";
import { checkFlow } from "../factory/parse.js";
import { describeCondition } from "./condition.js";

const defaults = { models: { default: "anthropic/claude-sonnet" } };

describe("describeCondition", () => {
  it("says a condition in words", () => {
    expect(describeCondition({ labels: ["bug", "hotfix"] })).toBe("labels bug or hotfix");
    expect(describeCondition({ labels: ["bug"], risk: { atMost: "low" } })).toBe(
      "label bug, and risk at most low",
    );
    expect(describeCondition({ risk: { atLeast: "medium", atMost: "high" } })).toBe(
      "risk medium to high",
    );
    expect(
      describeCondition({ any: [{ paths: ["docs/**"] }, { not: { labels: ["a", "b"] } }] }),
    ).toBe("changes docs/** or not (labels a or b)");
    expect(
      describeCondition({
        all: [
          { labels: ["x"] },
          { any: [{ labels: ["y"] }, { all: [{ labels: ["z"] }, { paths: ["p"] }] }] },
        ],
      }),
    ).toBe("label x and (label y or (label z and changes p))");
  });
});

describe("checkFlow", () => {
  it("draws a list of stages as it runs: one after the other, failed work back to the agent", () => {
    const { errors, picture } = checkFlow(
      {
        stages: {
          build: { agent: "developer" },
          tests: { suites: ["unit"] },
          docs: { agent: "writer", when: { labels: ["docs"] } },
          merge: { kind: "merge" },
        },
      },
      defaults,
    );
    expect(errors).toEqual([]);
    expect(picture?.nodes.map(({ id, type }) => `${type}:${id}`)).toEqual([
      "start:@start",
      "stage:build",
      "stage:tests",
      "stage:docs",
      "stage:merge",
      "end:@end",
    ]);
    expect(picture?.nodes[2]?.stage).toEqual({ name: "tests", kind: "tests", detail: "unit" });
    expect(picture?.nodes[3]?.stage?.when).toBe("label docs");
    expect(picture?.edges).toContainEqual({ from: "tests", to: "build", on: "failed" });
    expect(picture?.edges).toContainEqual({ from: "merge", to: "@end", on: "passed" });
  });

  it("says how many people an approval of four eyes waits for", () => {
    const { picture } = checkFlow(
      { stages: { build: { agent: "developer" }, approve: { kind: "approval", approvals: 2 } } },
      defaults,
    );
    expect(picture?.nodes[2]?.stage).toMatchObject({
      kind: "approval",
      detail: "2 people, four eyes",
    });
  });

  it("draws stages side by side as one node, and conditions on edges", () => {
    const { errors, picture } = checkFlow(
      {
        stages: {
          build: { agent: "developer" },
          unit: { suites: ["unit"] },
          review: { agent: "reviewer", verifies: true },
          docs: { agent: "writer" },
          merge: { kind: "merge" },
        },
        edges: [
          "start -> build",
          "build -> [unit, review]",
          { from: ["unit", "review"], to: "docs", when: { labels: ["docs"] } },
          "[unit, review] -> merge",
          "docs -> merge",
          "merge -> end",
        ],
      },
      defaults,
    );
    expect(errors).toEqual([]);
    const group = picture?.nodes.find((node) => node.type === "group");
    expect(group?.members?.map(({ name }) => name)).toEqual(["unit", "review"]);
    expect(group?.join).toBe("all");
    expect(picture?.edges).toContainEqual({
      from: group?.id,
      to: "docs",
      on: "passed",
      when: "label docs",
    });
  });

  it("still draws a flow whose graph is wrong, and says what is wrong", () => {
    const { errors, picture } = checkFlow(
      {
        stages: {
          build: { agent: "developer" },
          lost: { agent: "reviewer", verifies: true },
          merge: { kind: "merge" },
        },
        edges: ["start -> build", "build -> merge", "merge -> end"],
      },
      defaults,
    );
    expect(errors).toEqual([{ path: "edges", message: "`lost` can never be reached" }]);
    expect(picture?.nodes.map(({ id }) => id)).toContain("lost");
  });

  it("leaves the default model to projects, where the organization has none", () => {
    expect(checkFlow({ stages: { build: { agent: "developer" } } }).errors).toEqual([]);
  });

  it("has no picture of what cannot be read", () => {
    const { errors, picture } = checkFlow({ stages: { build: { kind: "nothing" } } }, defaults);
    expect(errors[0]?.path).toBe("stages.build.kind");
    expect(picture).toBeNull();
  });

  it("adds the stages the organization requires, as projects get them", () => {
    const { picture } = checkFlow(
      { stages: { build: { agent: "developer" }, merge: { kind: "merge" } } },
      {
        ...defaults,
        stages: { secrets: { agent: "reviewer", verifies: true } },
        minimum: { library: ["secrets"] },
      },
    );
    expect(picture?.nodes.map(({ id }) => id)).toEqual([
      "@start",
      "build",
      "secrets",
      "merge",
      "@end",
    ]);
    expect(picture?.nodes[2]?.stage?.from).toBe("org://secrets");
  });
});
