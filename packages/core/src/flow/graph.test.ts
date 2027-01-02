import { describe, expect, it } from "vitest";
import type { FactoryConfig } from "../factory/config.js";
import { pipelineOf } from "../factory/config.js";
import { parseFactoryYaml } from "../factory/parse.js";
import {
  compileStages,
  END,
  earlier,
  type FlowGraph,
  first,
  flowChecks,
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
      "`a` leads back to itself with no `when` on the way",
      "`b` leads back to itself with no `when` on the way",
      "`a` never leads to the end",
      "`b` never leads to the end",
    ]);
  });

  it("finds edges to nowhere, and two ways for one outcome", () => {
    expect(flowProblems(flow([...line(START, "a", "b", END), ...line("a", "c")]))).toEqual([
      "an edge leads to `c`, which is no stage",
      "`a` has two ways when it has passed: all but the last need a `when`",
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

describe("edges", () => {
  const stages = `suites: { unit: { command: "true" } }
stages:
  spec: { agent: writer, gate: auto }
  build: { agent: developer, gate: auto }
  tests: { suites: [unit], gate: auto }
  docs: { agent: writer, gate: auto }
  merge: { kind: merge }
  announce: { kind: notify, to: [team] }
`;

  it("go where they say; a stage without one goes to the next listed", () => {
    const config = factory(`${stages}edges:
  - start -> build
  - build -> tests
  - { from: tests, to: docs, when: { paths: ["api/**"] } }
  - tests -> merge
  - { from: tests, to: spec, on: failed }
`);
    const flow = flowOf(config);
    expect(first(flow)).toBe("build");
    const api = { paths: ["api/x.ts"], labels: [], risk: undefined };
    const other = { paths: ["web/x.ts"], labels: [], risk: undefined };
    expect(next(flow, "tests", "passed", api)).toBe("docs");
    expect(next(flow, "tests", "passed", other)).toBe("merge");
    // What the ticket changed is not known: the stage runs rather than not.
    expect(next(flow, "tests", "passed", { ...other, paths: undefined })).toBe("docs");
    expect(next(flow, "docs", "passed", api)).toBe("merge");
    expect(next(flow, "tests", "failed")).toBe("spec");
    expect(next(flow, "merge", "passed")).toBe("announce");
    expect(next(flow, "announce", "passed")).toBe(END);
  });

  it("a stage with only ways that have a condition goes to the next listed otherwise", () => {
    const config = factory(`${stages}edges:
  - { from: build, to: docs, when: { labels: [docs] } }
`);
    const flow = flowOf(config);
    expect(next(flow, "build", "passed", { paths: [], labels: [], risk: undefined })).toBe("tests");
    expect(next(flow, "build", "passed", { paths: [], labels: ["docs"], risk: undefined })).toBe(
      "docs",
    );
  });

  it("are checked: their ends, where work goes back, the way to the end, and after the merge", () => {
    const errors = (yaml: string) => {
      const result = parseFactoryYaml(
        `version: 1\nmodels: { default: anthropic/claude-opus-5-5 }\n${stages}edges:\n${yaml}`,
      );
      return result.ok ? [] : result.errors.map(({ path, message }) => `${path}: ${message}`);
    };
    expect(errors("  - build -> nowhere\n  - { from: tests, to: merge, on: failed }\n")).toEqual([
      "edges.0: `nowhere` is no stage",
      "edges.1: failed work goes back to a stage in which an agent does the work; `merge` is none",
    ]);
    expect(errors("  - tests -> build\n")).toEqual(
      expect.arrayContaining(["edges: `build` leads back to itself with no `when` on the way"]),
    );
    expect(errors("  - tests -> merge\n  - merge -> docs\n  - docs -> announce\n")).toEqual([
      "edges: `docs` comes after the last merge on its way, but can change the branch: only `notify`, tests, deployments and stages a person does come there; lead it to a `merge` stage",
    ]);
    expect(errors("  - build -> tests\n  - x -> y -> z\n")).toEqual([
      "edges.1: write it as `<from> -> <to>`, with `[a, b]` for stages side by side, or as `{ from, to, on, when, join }`",
    ]);
  });
});

describe("edges and the organization's minimum", () => {
  it("keep the stages it adds on the way", () => {
    const result = parseFactoryYaml(
      `version: 1
models: { default: anthropic/claude-opus-5-5 }
stages:
  build: { agent: developer }
  docs: { agent: writer, verifies: true }
  sign-off: { gate: manual }
edges:
  - { from: build, to: docs, when: { labels: [docs] } }
  - build -> sign-off
`,
      { minimum: { stages: ["security-review"] } },
    );
    if (!result.ok) throw new Error(JSON.stringify(result.errors));
    const flow = flowOf(result.config);
    expect(next(flow, "build", "passed")).toBe("security-review");
    expect(next(flow, "security-review", "passed")).toBe("sign-off");
    const docs = { paths: [], labels: ["docs"], risk: undefined };
    expect(next(flow, "security-review", "passed", docs)).toBe("docs");
    expect(flowChecks(result.config)).toEqual([]);
  });
});

describe("edges around the organization's required stages", () => {
  it("are refused: every way from code to the merge passes them", () => {
    const result = parseFactoryYaml(
      `version: 1
models: { default: anthropic/claude-opus-5-5 }
stages:
  build: { agent: developer }
  docs: { agent: writer }
  merge: { kind: merge }
edges:
  - build -> merge
`,
      { minimum: { stages: ["security-review"] } },
    );
    expect(result.ok ? [] : result.errors.map(({ message }) => message)).toEqual([
      "`build` leads on past the organization's required `security-review`: lead its ways through the stages that come after the last stage that changes code",
    ]);
  });
});

describe("a task in a project with edges", () => {
  it("is its one stage, without the pipeline's ways", () => {
    const config = factory(`stages:
  build: { agent: developer }
  docs: { agent: writer }
edges:
  - start -> docs
tasks:
  update: { on: { schedule: "0 6 * * 1" }, agent: developer, prompt: repo://update.md }
`);
    const flow = flowOf(pipelineOf(config, "update"));
    expect(first(flow)).toBe("update");
    expect(next(flow, "update", "passed")).toBe(END);
  });
});

describe("stages side by side in edges", () => {
  const head = `version: 1
models: { default: anthropic/claude-opus-5-5 }
suites: { unit: { command: "true" } }
stages:
  build: { agent: developer }
  tests: { suites: [unit] }
  security: { agent: developer, uses: security-review }
  docs: { agent: writer }
  sign-off: { gate: manual }
edges:
`;
  const errors = (edges: string, defaults?: Parameters<typeof parseFactoryYaml>[1]) => {
    const result = parseFactoryYaml(head + edges, defaults);
    return result.ok ? [] : result.errors.map(({ path, message }) => `${path}: ${message}`);
  };

  it("make one group, entered and left as one node", () => {
    const result = parseFactoryYaml(
      `${head}  - build -> [tests, security]\n  - "[security, tests] -> docs"\n`,
    );
    if (!result.ok) throw new Error(JSON.stringify(result.errors));
    const flow = flowOf(result.config);
    expect(flow.groups).toEqual([
      { node: "@[security,tests]", stages: ["tests", "security"], join: "all" },
    ]);
    expect(next(flow, "build", "passed")).toBe("@[security,tests]");
    expect(next(flow, "@[security,tests]", "passed")).toBe("docs");
    expect(next(flow, "tests", "failed")).toBe("build");
    expect(earlier(flow, "docs")).toEqual(["build", "tests", "security"]);
    expect(earlier(flow, "security")).toEqual(["build"]);
  });

  it("are only checks with auto gates, in one group, led to as a group", () => {
    expect(errors("  - tests -> [docs, sign-off]\n")).toEqual([
      "stages.docs: only tests, checks, external stages and stages that verify run side by side: they change nothing, so no two agents push to the branch at once",
      "stages.sign-off: only tests, checks, external stages and stages that verify run side by side: they change nothing, so no two agents push to the branch at once",
      "stages.sign-off: a stage that runs side by side has an `auto` gate: its group decides as one",
    ]);
    expect(errors("  - build -> [tests, security]\n  - security -> docs\n")).toEqual([
      "stages.security: it runs side by side with others: lead edges to and from the group of them, `[tests, security]`",
    ]);
    expect(errors("  - { from: build, to: [tests, security], on: failed }\n")).toContain(
      "edges.0: failed work goes back from one stage to one stage",
    );
  });

  it("with join: any do not count as passing a stage the organization requires", () => {
    const edges =
      "  - build -> [tests, security]\n  - { from: [tests, security], to: docs, join: any }\n  - docs -> sign-off\n";
    const required = { minimum: { stages: ["security-review" as const] } };
    // docs changes code, so the required stage comes after it, and sign-off ends the way.
    expect(errors(edges, required)).toEqual([]);
    expect(
      errors(
        "  - build -> [tests, security]\n  - { from: [tests, security], to: sign-off, join: any }\n  - docs -> sign-off\n",
        required,
      ),
    ).toContain(
      "edges: `build` leads on past the organization's required `security-review`: lead its ways through the stages that come after the last stage that changes code",
    );
  });
});
