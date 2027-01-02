/**
 * A flow: the way of a ticket through its stages, as a graph from `start` to
 * `end`. The orchestrator asks it where a ticket goes when a stage passes and
 * where work goes back when a stage finds it wanting.
 *
 * A project's `stages:` list is a flow too: each stage passes to the next one,
 * and tests and verifications send work back to the last agent stage before
 * them that does the work. `compileStages` writes that down, so that a list and
 * a graph behave the same.
 */

import type { FactoryConfig, Stage } from "../factory/config.js";

/** The node where a ticket enters its flow. No stage can be called so: stage names have no `@`. */
export const START = "@start";
/** The node where the flow ends, and the ticket is done. */
export const END = "@end";

/** What happened in a stage, as far as where the ticket goes next is concerned. */
export type Outcome =
  /** The stage's work passed its gate. */
  | "passed"
  /** Tests or a check found the work wanting: it goes back to be fixed. */
  | "failed";

export interface FlowEdge {
  from: string;
  to: string;
  on: Outcome;
}

export interface FlowGraph {
  /** The stages, by name, in the order they are shown. */
  stages: string[];
  edges: FlowEdge[];
}

/**
 * The flow of a `stages:` list: one stage after the other; each stage that
 * sends work back sends it to the last agent stage before it that does the work.
 */
export function compileStages(stages: readonly Stage[]): FlowGraph {
  const names = stages.map(({ name }) => name);
  const order = [START, ...names, END];
  const passed: FlowEdge[] = order
    .slice(0, -1)
    .map((from, index) => ({ from, to: order[index + 1] as string, on: "passed" }));
  const failed: FlowEdge[] = stages.flatMap((stage, index) => {
    // Its `onFail` says where failed work goes: a stage it names, or none, for a person.
    const { onFail } = stage;
    if (onFail?.block) return [];
    const back = stages
      .slice(0, index)
      .reverse()
      .find(
        (earlier) =>
          earlier.kind === "agent" &&
          !earlier.verifies &&
          (onFail?.sendBackTo === undefined || earlier.name === onFail.sendBackTo),
      );
    return back === undefined ? [] : [{ from: stage.name, to: back.name, on: "failed" }];
  });
  return { stages: names, edges: [...passed, ...failed] };
}

/** The flow of a pipeline: the one it keeps, or its stages one after the other. */
export function flowOf(config: Pick<FactoryConfig, "flow" | "stages">): FlowGraph {
  return config.flow ?? compileStages(config.stages);
}

/**
 * Where a ticket goes from `from` on `outcome`: a stage's name, `END`, or
 * undefined if the flow has no such way.
 */
export function next(flow: FlowGraph, from: string, outcome: Outcome): string | undefined {
  return flow.edges.find((edge) => edge.from === from && edge.on === outcome)?.to;
}

/** Whether passing `stage` ends the flow. */
export function isLast(flow: FlowGraph, stage: string): boolean {
  return next(flow, stage, "passed") === END;
}

/** The stage a ticket starts in, if the flow has one. */
export function first(flow: FlowGraph): string | undefined {
  const to = next(flow, START, "passed");
  return to === END ? undefined : to;
}

/**
 * The stages a ticket passes before it reaches `stage`, in the flow's order:
 * those from which its `passed` edges lead there.
 */
export function earlier(flow: FlowGraph, stage: string): string[] {
  const into = (node: string) =>
    flow.edges.filter((edge) => edge.to === node && edge.on === "passed").map(({ from }) => from);
  const before = reach(stage, into);
  return flow.stages.filter((name) => name !== stage && before.has(name));
}

/**
 * What is wrong with a flow, in words for the people who wrote it; empty if
 * nothing. Every stage can be reached from `start`, every stage leads to
 * `end`, and no stage has two ways for the same outcome.
 */
export function flowProblems(flow: FlowGraph): string[] {
  const problems: string[] = [];
  const known = new Set([START, END, ...flow.stages]);
  if (new Set(flow.stages).size !== flow.stages.length) problems.push("a stage is listed twice");
  for (const { from, to, on } of flow.edges) {
    if (!known.has(from)) problems.push(`an edge starts at \`${from}\`, which is no stage`);
    if (!known.has(to)) problems.push(`an edge leads to \`${to}\`, which is no stage`);
    if (from === END) problems.push("nothing can come after the end");
    if (to === START) problems.push("nothing can lead back to the start");
    if (on === "failed" && (from === START || to === END)) {
      problems.push(`\`${from}\` cannot send work back to \`${to}\``);
    }
  }
  const seen = new Set<string>();
  for (const { from, on } of flow.edges) {
    const key = `${from} ${on}`;
    if (seen.has(key)) problems.push(`\`${from}\` has two ways when it has ${on}`);
    seen.add(key);
  }
  if (next(flow, START, "passed") === undefined) problems.push("the flow has no first stage");
  const passing = (from: string) =>
    flow.edges.filter((edge) => edge.from === from && edge.on === "passed").map(({ to }) => to);
  const reached = reach(START, passing);
  for (const stage of flow.stages) {
    if (!reached.has(stage)) problems.push(`\`${stage}\` can never be reached`);
    if (!reach(stage, passing).has(END)) problems.push(`\`${stage}\` never leads to the end`);
  }
  return [...new Set(problems)];
}

/** The nodes reachable from `from`, itself included. */
function reach(from: string, following: (node: string) => string[]): Set<string> {
  const seen = new Set([from]);
  const queue = [from];
  for (let node = queue.pop(); node !== undefined; node = queue.pop()) {
    for (const to of following(node)) {
      if (!seen.has(to)) {
        seen.add(to);
        queue.push(to);
      }
    }
  }
  return seen;
}
