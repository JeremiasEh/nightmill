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
import { type Condition, type Facts, holds } from "./condition.js";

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
  /** Taken only where it holds; of a stage's ways for one outcome, the first that does. */
  when?: Condition | undefined;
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

/**
 * The flow of stages with the `edges` a project wrote: its edges first; a
 * stage with no way on, or only ways with a `when`, goes on to the next one
 * listed; where work goes back, as `compileStages` says, unless an edge says
 * otherwise.
 */
export function compileFlow(stages: readonly Stage[], edges?: readonly FlowEdge[]): FlowGraph {
  const listed = compileStages(stages);
  if (edges === undefined) return listed;
  const names = stages.map(({ name }) => name);
  const withDefaults = (on: Outcome, defaults: readonly FlowEdge[], from: readonly string[]) => {
    const own = edges.filter((edge) => edge.on === on);
    const starts = [...new Set([...from, ...own.map((edge) => edge.from)])];
    return starts.flatMap((node) => {
      const ways = own.filter((edge) => edge.from === node);
      const open = ways.length === 0 || ways.every((edge) => edge.when !== undefined);
      return [...ways, ...(open ? defaults.filter((edge) => edge.from === node) : [])];
    });
  };
  const listedEdges = (on: Outcome) => listed.edges.filter((edge) => edge.on === on);
  return {
    stages: names,
    edges: [
      ...withDefaults("passed", listedEdges("passed"), [START, ...names]),
      ...withDefaults("failed", listedEdges("failed"), names),
    ],
  };
}

/**
 * The stages and edges with `added` put after `after`, one after the other:
 * where the project's edges went on from `after`, they go on from the last
 * one added.
 */
export function insertAfter(
  config: Pick<FactoryConfig, "stages" | "edges">,
  after: string,
  added: readonly Stage[],
): Pick<FactoryConfig, "stages" | "edges"> {
  const at = config.stages.findIndex(({ name }) => name === after);
  const last = added.at(-1);
  const stages = [...config.stages.slice(0, at + 1), ...added, ...config.stages.slice(at + 1)];
  if (config.edges === undefined || last === undefined) return { stages };
  const moved = config.edges.map((edge) =>
    edge.from === after && edge.on === "passed" ? { ...edge, from: last.name } : edge,
  );
  const chain = [after, ...added.map(({ name }) => name)];
  const into = chain
    .slice(0, -1)
    .map((from, index) => ({ from, to: chain[index + 1] as string, on: "passed" as const }));
  return { stages, edges: [...into, ...moved] };
}

/** The flow of a pipeline: the one it keeps, or its stages with their edges. */
export function flowOf(config: Pick<FactoryConfig, "flow" | "stages" | "edges">): FlowGraph {
  return config.flow ?? compileFlow(config.stages, config.edges);
}

/**
 * Where a ticket goes from `from` on `outcome`: a stage's name, `END`, or
 * undefined if the flow has no such way. With what is known of the ticket,
 * the first way whose `when` holds, or is not known; without, the first way
 * without a `when`, else the first.
 */
export function next(
  flow: FlowGraph,
  from: string,
  outcome: Outcome,
  facts?: Facts,
): string | undefined {
  const ways = flow.edges.filter((edge) => edge.from === from && edge.on === outcome);
  if (facts === undefined) return (ways.find((edge) => edge.when === undefined) ?? ways[0])?.to;
  return ways.find((edge) => edge.when === undefined || holds(edge.when, facts) !== false)?.to;
}

/** Whether passing `stage` ends the flow, for a ticket of these facts. */
export function isLast(flow: FlowGraph, stage: string, facts?: Facts): boolean {
  return next(flow, stage, "passed", facts) === END;
}

/** The stage a ticket starts in, if the flow has one. */
export function first(flow: FlowGraph, facts?: Facts): string | undefined {
  const to = next(flow, START, "passed", facts);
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
  // Of a stage's ways for one outcome, those after one without a `when` are never taken.
  const seen = new Set<string>();
  for (const { from, on, when } of flow.edges) {
    const key = `${from} ${on}`;
    if (seen.has(key)) {
      problems.push(`\`${from}\` has two ways when it has ${on}: all but the last need a \`when\``);
    }
    if (when === undefined) seen.add(key);
  }
  // A way round that no condition leaves would never end.
  const always = (node: string) =>
    flow.edges
      .filter((edge) => edge.from === node && edge.on === "passed" && edge.when === undefined)
      .map(({ to }) => to);
  for (const stage of flow.stages) {
    if (always(stage).some((to) => reach(to, always).has(stage))) {
      problems.push(`\`${stage}\` leads back to itself with no \`when\` on the way`);
    }
  }
  if (next(flow, START, "passed") === undefined) problems.push("the flow has no first stage");
  const passing = (from: string) =>
    flow.edges.filter((edge) => edge.from === from && edge.on === "passed").map(({ to }) => to);
  // Work sent back reaches a stage as well, such as a specification only done again.
  const any = (from: string) => flow.edges.filter((edge) => edge.from === from).map(({ to }) => to);
  const reached = reach(START, any);
  for (const stage of flow.stages) {
    if (!reached.has(stage)) problems.push(`\`${stage}\` can never be reached`);
    if (!reach(stage, passing).has(END)) problems.push(`\`${stage}\` never leads to the end`);
  }
  return [...new Set(problems)];
}

/**
 * What is wrong with the flow a pipeline's `edges` make: that of
 * `flowProblems`, and stages that change the ticket's branch after its last
 * merge, where nothing would merge what they change.
 */
export function flowChecks(config: Pick<FactoryConfig, "flow" | "stages" | "edges">): string[] {
  const flow = flowOf(config);
  const kindOf = (name: string) => config.stages.find((stage) => stage.name === name)?.kind;
  const passing = (from: string) =>
    flow.edges.filter((edge) => edge.from === from && edge.on === "passed").map(({ to }) => to);
  const merges = flow.stages.filter((name) => kindOf(name) === "merge");
  const afterMerge = new Set(merges.flatMap((merge) => [...reach(merge, passing)]));
  const unmerged = flow.stages.filter(
    (name) =>
      afterMerge.has(name) &&
      kindOf(name) !== "merge" &&
      ![...reach(name, passing)].some((later) => later !== name && kindOf(later) === "merge"),
  );
  const changesNothing = new Set<Stage["kind"] | undefined>([
    "notify",
    "manual",
    "tests",
    "deploy",
  ]);
  return [
    ...flowProblems(flow),
    ...unmerged
      .filter((name) => !changesNothing.has(kindOf(name)))
      .map(
        (name) =>
          `\`${name}\` comes after the last merge on its way, but can change the branch: only \`notify\`, tests, deployments and stages a person does come there; lead it to a \`merge\` stage`,
      ),
  ];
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
