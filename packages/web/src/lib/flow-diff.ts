/** What changed between two versions of a flow: in words, and line by line. */

import { stringify } from "yaml";
import { type DraftEdge, edgesOf, endKey, type FlowDraft, whenWords } from "./flow-model.js";

export interface FlowChanges {
  added: string[];
  removed: string[];
  /** Stages of both whose settings differ. */
  changed: string[];
  waysAdded: string[];
  waysRemoved: string[];
  /** The YAML of both, line by line. */
  lines: { kind: "same" | "added" | "removed"; text: string }[];
}

/** A way between stages in words, such as `tests back to build` or `a on to b if label docs`. */
export function wayWords(edge: DraftEdge): string {
  const condition = edge.when === undefined ? "" : ` if ${whenWords(edge.when)}`;
  const join = edge.join === "any" ? " once one passed" : "";
  return `${endKey(edge.from)} ${edge.on === "failed" ? "back to" : "on to"} ${endKey(edge.to)}${join}${condition}`;
}

/** The lines of `after` against those of `before`: what stayed, what came, what went. */
export function lineDiff(before: string[], after: string[]): FlowChanges["lines"] {
  // The longest run of lines both have, found from the end, then walked from the start.
  const longest = Array.from({ length: before.length + 1 }, () =>
    new Array<number>(after.length + 1).fill(0),
  );
  for (let i = before.length - 1; i >= 0; i--) {
    for (let j = after.length - 1; j >= 0; j--) {
      const row = longest[i] as number[];
      row[j] =
        before[i] === after[j]
          ? ((longest[i + 1] as number[])[j + 1] as number) + 1
          : Math.max((longest[i + 1] as number[])[j] as number, row[j + 1] as number);
    }
  }
  const lines: FlowChanges["lines"] = [];
  let [i, j] = [0, 0];
  while (i < before.length || j < after.length) {
    if (i < before.length && j < after.length && before[i] === after[j]) {
      lines.push({ kind: "same", text: before[i] as string });
      i++;
      j++;
    } else if (
      j < after.length &&
      (i >= before.length ||
        ((longest[i] as number[])[j + 1] as number) >= ((longest[i + 1] as number[])[j] as number))
    ) {
      lines.push({ kind: "added", text: after[j] as string });
      j++;
    } else {
      lines.push({ kind: "removed", text: before[i] as string });
      i++;
    }
  }
  return lines;
}

const yamlLines = (flow: FlowDraft) =>
  stringify(flow.edges === undefined ? { stages: flow.stages } : flow)
    .trimEnd()
    .split("\n");

export function flowChanges(before: FlowDraft, after: FlowDraft): FlowChanges {
  const [old, now] = [Object.keys(before.stages), Object.keys(after.stages)];
  const ways = (flow: FlowDraft) => new Set(edgesOf(flow).map(wayWords));
  const [oldWays, newWays] = [ways(before), ways(after)];
  return {
    added: now.filter((name) => !old.includes(name)),
    removed: old.filter((name) => !now.includes(name)),
    changed: now.filter(
      (name) =>
        old.includes(name) &&
        JSON.stringify(before.stages[name]) !== JSON.stringify(after.stages[name]),
    ),
    waysAdded: [...newWays].filter((way) => !oldWays.has(way)),
    waysRemoved: [...oldWays].filter((way) => !newWays.has(way)),
    lines: lineDiff(yamlLines(before), yamlLines(after)),
  };
}
