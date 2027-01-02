import { describe, expect, it } from "vitest";
import type { FactoryConfig } from "../factory/config.js";
import { parseFactoryYaml } from "../factory/parse.js";
import {
  compileStages,
  END,
  earlier,
  type FlowGraph,
  first,
  flowOf,
  flowProblems,
  isLast,
  next,
  START,
} from "./graph.js";

function factory(yaml: string): FactoryConfig {
  const result = parseFactoryYaml(
    `version: 1\nmodels: { default: anthropic/claude-opus-5-5 }\n${yaml}`,
  );
  if (!result.ok) throw new Error(JSON.stringify(result.errors));
  return result.config;
}

const pipeline = factory(`stages:
  story: { agent: writer, delivers: docs/stories/ }
  build: { agent: developer }
  tests: { suites: [unit] }
  check: { agent: reviewer, verifies: true }
  sign-off: { gate: manual }
suites:
  unit: { command: npm test }
`);

describe("a stages: list as a flow", () => {
  const flow = compileStages(pipeline.stages);

  it("passes from each stage to the next, from the start to the end", () => {
    expect(flow.stages).toEqual(["story", "build", "tests", "check", "sign-off"]);
    expect(first(flow)).toBe("story");
    expect(next(flow, "story", "passed")).toBe("build");
    expect(next(flow, "check", "passed")).toBe("sign-off");
    expect(next(flow, "sign-off", "passed")).toBe(END);
    expect(isLast(flow, "sign-off")).toBe(true);
    expect(isLast(flow, "check")).toBe(false);
  });

  it("sends work back to the last agent stage before that does the work", () => {
    expect(next(flow, "tests", "failed")).toBe("build");
    expect(next(flow, "check", "failed")).toBe("build");
    expect(next(flow, "sign-off", "failed")).toBe("build");
    // A story writes documents, but an agent does the work: it is the last one before build.
    expect(next(flow, "build", "failed")).toBe("story");
    expect(next(flow, "story", "failed")).toBeUndefined();
  });

  it("knows the stages before each one", () => {
    expect(earlier(flow, "story")).toEqual([]);
    expect(earlier(flow, "tests")).toEqual(["story", "build"]);
    expect(earlier(flow, "sign-off")).toEqual(["story", "build", "tests", "check"]);
  });

  it("has nothing wrong with it", () => {
    expect(flowProblems(flow)).toEqual([]);
  });

  it("is the flow of a pipeline that keeps none", () => {
    expect(flowOf(pipeline)).toEqual(flow);
    const kept: FlowGraph = { stages: ["build"], edges: [] };
    expect(flowOf({ ...pipeline, flow: kept })).toBe(kept);
  });

  it("of no stages goes from the start to the end", () => {
    const empty = compileStages([]);
    expect(first(empty)).toBeUndefined();
    expect(next(empty, START, "passed")).toBe(END);
  });
});

describe("flowProblems", () => {
  const flow = (edges: FlowGraph["edges"], stages = ["a", "b"]): FlowGraph => ({ stages, edges });
  const line = (...nodes: string[]) =>
    nodes.slice(0, -1).map((from, index) => ({
      from,
      to: nodes[index + 1] as string,
      on: "passed" as const,
    }));

  it("finds stages that cannot be reached, or never lead to the end", () => {
    expect(flowProblems(flow(line(START, "a", END)))).toEqual([
      "`b` can never be reached",
      "`b` never leads to the end",
    ]);
    expect(flowProblems(flow([...line(START, "a", "b"), ...line("b", "a")]))).toEqual([
      "`a` never leads to the end",
      "`b` never leads to the end",
    ]);
  });

  it("finds edges to nowhere, and two ways for one outcome", () => {
    expect(flowProblems(flow([...line(START, "a", "b", END), ...line("a", "c")]))).toEqual([
      "an edge leads to `c`, which is no stage",
      "`a` has two ways when it has passed",
    ]);
  });

  it("allows going back on failure, but not from or to the ends", () => {
    const back = { from: "b", to: "a", on: "failed" as const };
    expect(flowProblems(flow([...line(START, "a", "b", END), back]))).toEqual([]);
    const wrong = { from: "a", to: END, on: "failed" as const };
    expect(flowProblems(flow([...line(START, "a", "b", END), wrong]))).toEqual([
      "`a` cannot send work back to `@end`",
    ]);
  });

  it("needs a first stage, and stages listed once", () => {
    expect(flowProblems(flow([], []))).toEqual(["the flow has no first stage"]);
    expect(flowProblems(flow(line(START, "a", END), ["a", "a"]))).toContain(
      "a stage is listed twice",
    );
  });
});

describe("onFail", () => {
  it("sends failed work where it says, or nowhere", () => {
    const config = factory(`suites: { unit: { command: "true" } }
stages:
  spec: { agent: developer }
  build: { agent: developer }
  tests: { suites: [unit], onFail: { sendBackTo: spec } }
  review: { kind: review, onFail: { block: true } }
`);
    const flow = compileStages(config.stages);
    expect(next(flow, "tests", "failed")).toBe("spec");
    expect(next(flow, "review", "failed")).toBeUndefined();
    expect(next(flow, "build", "failed")).toBe("spec");
  });
});
