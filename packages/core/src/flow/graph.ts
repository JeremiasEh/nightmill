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
  /** Stages that run side by side: edges lead to and from the group's node, not its stages. */
  groups?: FlowGroup[];
}

/** Stages that run side by side, and whether the flow goes on once all or one of them passed. */
export interface FlowGroup {
  /** Its node in the flow's edges: see `groupNode`. */
  node: string;
  /** In the order they are listed. */
  stages: string[];
  join: "all" | "any";
}

/** The node of a group of stages: the same, whatever order they are named in. */
export function groupNode(stages: readonly string[]): string {
  return `@[${[...stages].sort().join(",")}]`;
}

/** The group `stage` runs in, if it runs side by side with others. */
export function groupOf(flow: FlowGraph, stage: string): FlowGroup | undefined {
  return flow.groups?.find((group) => group.node === stage || group.stages.includes(stage));
}

/** Where a ticket can go on from `node` once it passed: a group leads into its stages, too. */
function forward(flow: FlowGraph, node: string): string[] {
  const group = groupOf(flow, node);
  const from = group?.node ?? node;
  const out = flow.edges
    .filter((edge) => edge.from === from && edge.on === "passed")
    .map(({ to }) => to);
  return group !== undefined && group.node === node ? [...group.stages, ...out] : out;
}

/** Where a ticket can come from to `node`: a stage of a group, from where its group is entered. */
function backward(flow: FlowGraph, node: string): string[] {
  const group = groupOf(flow, node);
  const to = group?.node ?? node;
  const into = flow.edges
    .filter((edge) => edge.to === to && edge.on === "passed")
    .map(({ from }) => from);
  return group !== undefined && group.node === node ? [...into, ...group.stages] : into;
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
export function compileFlow(
  stages: readonly Stage[],
  edges?: readonly FlowEdge[],
  groups?: readonly FlowGroup[],
): FlowGraph {
  const listed = compileStages(stages);
  if (edges === undefined) return listed;
  const names = stages.map(({ name }) => name);
  const all = groups ?? [];
  const nodeOf = (name: string) => all.find((group) => group.stages.includes(name))?.node ?? name;
  // A stage of a group goes on with its group, which goes on after the last of its stages.
  const after = (index: number) => nodeOf(names[index + 1] ?? END);
  const passedDefaults: FlowEdge[] = [
    { from: START, to: nodeOf(names[0] ?? END), on: "passed" },
    ...names.flatMap((name, index) =>
      nodeOf(name) === name ? [{ from: name, to: after(index), on: "passed" as const }] : [],
    ),
    ...all.map((group) => ({
      from: group.node,
      to: after(Math.max(...group.stages.map((name) => names.indexOf(name)))),
      on: "passed" as const,
    })),
  ];
  const withDefaults = (on: Outcome, defaults: readonly FlowEdge[], from: readonly string[]) => {
    const own = edges.filter((edge) => edge.on === on);
    const starts = [...new Set([...from, ...own.map((edge) => edge.from)])];
    return starts.flatMap((node) => {
      const ways = own.filter((edge) => edge.from === node);
      const open = ways.length === 0 || ways.every((edge) => edge.when !== undefined);
      return [...ways, ...(open ? defaults.filter((edge) => edge.from === node) : [])];
    });
  };
  const grouped = new Set(all.flatMap((group) => group.stages));
  return {
    stages: names,
    edges: [
      ...withDefaults("passed", passedDefaults, [
        START,
        ...names.filter((name) => !grouped.has(name)),
        ...all.map((group) => group.node),
      ]),
      ...withDefaults(
        "failed",
        listed.edges.filter((edge) => edge.on === "failed"),
        names,
      ),
    ],
    ...(all.length > 0 && {
      groups: all.map((group) => ({ ...group, stages: [...group.stages] })),
    }),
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
export function flowOf(
  config: Pick<FactoryConfig, "flow" | "stages" | "edges" | "groups">,
): FlowGraph {
  return config.flow ?? compileFlow(config.stages, config.edges, config.groups);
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
  const before = reach(stage, (node) => backward(flow, node));
  return flow.stages.filter((name) => name !== stage && before.has(name));
}

/**
 * What is wrong with a flow, in words for the people who wrote it; empty if
 * nothing. Every stage can be reached from `start`, every stage leads to
 * `end`, and no stage has two ways for the same outcome.
 */
export function flowProblems(flow: FlowGraph): string[] {
  const problems: string[] = [];
  const known = new Set([
    START,
    END,
    ...flow.stages,
    ...(flow.groups ?? []).map(({ node }) => node),
  ]);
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
  const always = (node: string) => {
    const from = groupOf(flow, node)?.node ?? node;
    return flow.edges
      .filter((edge) => edge.from === from && edge.on === "passed" && edge.when === undefined)
      .map(({ to }) => to);
  };
  for (const stage of flow.stages) {
    if (always(stage).some((to) => reach(to, always).has(stage))) {
      problems.push(`\`${stage}\` leads back to itself with no \`when\` on the way`);
    }
  }
  if (next(flow, START, "passed") === undefined) problems.push("the flow has no first stage");
  const passing = (from: string) => forward(flow, from);
  // Work sent back reaches a stage as well, such as a specification only done again.
  const any = (from: string) => [
    ...forward(flow, from),
    ...flow.edges.filter((edge) => edge.from === from && edge.on !== "passed").map(({ to }) => to),
  ];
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
export function flowChecks(
  config: Pick<FactoryConfig, "flow" | "stages" | "edges" | "groups">,
): string[] {
  const flow = flowOf(config);
  const kindOf = (name: string) => config.stages.find((stage) => stage.name === name)?.kind;
  const passing = (from: string) => forward(flow, from);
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
