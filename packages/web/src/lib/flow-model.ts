/**
 * A flow as it is written, for the editor: its `stages` and `edges` as in
 * `factory.yaml`, and the changes the canvas makes to them. Each change gives
 * a new flow and leaves the old one as it was. What the flow means when it
 * runs is the server's to say: see `checkFlow`.
 */

export type Stages = Record<string, Record<string, unknown>>;

export interface FlowDraft {
  stages: Stages;
  /** Left out: the stages run in the order they are listed. */
  edges?: unknown[];
}

/** An edge as written, with each end as a list of names: `start`, `end`, or stages. */
export interface DraftEdge {
  /** Where it is in `edges`; for one the order of the stages implies, where it would be. */
  index: number;
  /** No `edges`: the order of the stages implies it. */
  implied: boolean;
  from: string[];
  to: string[];
  on: "passed" | "failed";
  when?: unknown;
  join?: "all" | "any";
}

const NAME = "[a-z][a-z0-9]*(?:-[a-z0-9]+)*";
const END = String.raw`(${NAME}|\[\s*${NAME}(?:\s*,\s*${NAME})+\s*\])`;
const EDGE = new RegExp(String.raw`^\s*${END}\s*(?:->|→)\s*${END}\s*$`);
export const STAGE_NAME = new RegExp(`^${NAME}$`);

const namesOf = (end: unknown): string[] | undefined => {
  if (typeof end === "string") {
    return end
      .replace(/^\s*\[|\]\s*$/g, "")
      .split(",")
      .map((name) => name.trim());
  }
  return Array.isArray(end) && end.every((name) => typeof name === "string") ? end : undefined;
};

/** The key of an end: a stage's name, or `[a, b]` for stages side by side, whatever their order. */
export function endKey(names: readonly string[]): string {
  return names.length === 1 ? (names[0] as string) : `[${[...names].sort().join(", ")}]`;
}

/** The names an end's key stands for. */
export function namesOfKey(key: string): string[] {
  return namesOf(key) ?? [key];
}

/** The edges of a flow as written; without `edges`, those the order of its stages implies. */
export function edgesOf(draft: FlowDraft): DraftEdge[] {
  if (draft.edges === undefined) {
    const order = ["start", ...Object.keys(draft.stages), "end"];
    return order.slice(0, -1).map((from, index) => ({
      index,
      implied: true,
      from: [from],
      to: [order[index + 1] as string],
      on: "passed",
    }));
  }
  return draft.edges.flatMap((edge, index): DraftEdge[] => {
    if (typeof edge === "string") {
      const [, from, to] = EDGE.exec(edge) ?? [];
      const ends = [namesOf(from), namesOf(to)];
      if (ends[0] === undefined || ends[1] === undefined) return [];
      return [{ index, implied: false, from: ends[0], to: ends[1], on: "passed" }];
    }
    if (typeof edge !== "object" || edge === null) return [];
    const written = edge as Record<string, unknown>;
    const [from, to] = [namesOf(written.from), namesOf(written.to)];
    if (from === undefined || to === undefined) return [];
    return [
      {
        index,
        implied: false,
        from,
        to,
        on: written.on === "failed" ? "failed" : "passed",
        ...(written.when !== undefined && { when: written.when }),
        ...((written.join === "all" || written.join === "any") && { join: written.join }),
      },
    ];
  });
}

/** An edge as `factory.yaml` writes it: the short form where it says no more than its ends. */
export function written(edge: Omit<DraftEdge, "index" | "implied">): unknown {
  const end = (names: string[]) => (names.length === 1 ? (names[0] as string) : names);
  if (edge.on === "passed" && edge.when === undefined && edge.join === undefined) {
    const text = (names: string[]) => (names.length === 1 ? names[0] : `[${names.join(", ")}]`);
    return `${text(edge.from)} -> ${text(edge.to)}`;
  }
  return {
    from: end(edge.from),
    to: end(edge.to),
    ...(edge.on === "failed" && { on: "failed" }),
    ...(edge.join !== undefined && { join: edge.join }),
    ...(edge.when !== undefined && { when: edge.when }),
  };
}

/** The flow with its edges written out, as the order of its stages implies them if it has none. */
export function explicit(draft: FlowDraft): FlowDraft & { edges: unknown[] } {
  if (draft.edges !== undefined) return { ...draft, edges: draft.edges };
  return { ...draft, edges: edgesOf(draft).map(written) };
}

export function addStage(
  draft: FlowDraft,
  name: string,
  stage: Record<string, unknown>,
): FlowDraft {
  return { ...draft, stages: { ...draft.stages, [name]: stage } };
}

export function setStage(
  draft: FlowDraft,
  name: string,
  stage: Record<string, unknown>,
): FlowDraft {
  return { ...draft, stages: { ...draft.stages, [name]: stage } };
}

/** Without the stage: it leaves the edges it is at, and those left with no end go too. */
export function removeStage(draft: FlowDraft, name: string): FlowDraft {
  const { [name]: _, ...stages } = draft.stages;
  if (draft.edges === undefined) return { stages };
  const edges = edgesOf(draft).flatMap((edge) => {
    const [from, to] = [edge.from, edge.to].map((names) => names.filter((each) => each !== name));
    if (from === undefined || to === undefined || from.length === 0 || to.length === 0) return [];
    const { index: _i, implied: _m, join, ...rest } = edge;
    // A join is for stages side by side: with one stage left, there is none.
    return [written({ ...rest, from, to, ...(join !== undefined && from.length > 1 && { join }) })];
  });
  return { stages, edges };
}

/** The stage by another name, where it was in the order and in the edges. */
export function renameStage(draft: FlowDraft, from: string, to: string): FlowDraft {
  const stages = Object.fromEntries(
    Object.entries(draft.stages).map(([name, stage]) => [name === from ? to : name, stage]),
  );
  if (draft.edges === undefined) return { stages };
  const rename = (names: string[]) => names.map((name) => (name === from ? to : name));
  const edges = edgesOf(draft).map(({ index: _, implied: __, ...edge }) =>
    written({ ...edge, from: rename(edge.from), to: rename(edge.to) }),
  );
  return { stages, edges };
}

/** With a way from one end to another, unless it has it already. */
export function connect(
  draft: FlowDraft,
  from: readonly string[],
  to: readonly string[],
  on: "passed" | "failed",
): FlowDraft {
  const flow = explicit(draft);
  const same = edgesOf(flow).some(
    (edge) =>
      edge.on === on && endKey(edge.from) === endKey(from) && endKey(edge.to) === endKey(to),
  );
  if (same) return flow;
  return { ...flow, edges: [...flow.edges, written({ from: [...from], to: [...to], on })] };
}

export function removeEdge(draft: FlowDraft, index: number): FlowDraft {
  const flow = explicit(draft);
  return { ...flow, edges: flow.edges.filter((_, each) => each !== index) };
}

/** The edge with another condition, or none; and for one from stages side by side, when it goes on. */
export function setEdge(
  draft: FlowDraft,
  index: number,
  change: { when?: unknown; join?: "all" | "any" | undefined; on?: "passed" | "failed" },
): FlowDraft {
  const flow = explicit(draft);
  const edge = edgesOf(flow).find((each) => each.index === index);
  if (edge === undefined) return flow;
  const { index: _, implied: __, ...rest } = edge;
  const next = dropUndefined({ ...rest, ...change }) as Omit<DraftEdge, "index" | "implied">;
  return { ...flow, edges: flow.edges.map((each, at) => (at === index ? written(next) : each)) };
}

function dropUndefined<T>(value: T): T {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return value;
  return Object.fromEntries(
    Object.entries(value as Record<string, unknown>).filter(([, each]) => each !== undefined),
  ) as T;
}

/** A name for a new stage, from the one wanted: itself, or with a number, if taken. */
export function freeName(draft: FlowDraft, wanted: string): string {
  if (!Object.hasOwn(draft.stages, wanted) && wanted !== "start" && wanted !== "end") return wanted;
  for (let number = 2; ; number++) {
    const name = `${wanted}-${number}`;
    if (!Object.hasOwn(draft.stages, name)) return name;
  }
}

/** What a stage is, as written, in a few words: its kind and what it names. */
export function stageWords(stage: Record<string, unknown>): { kind: string; detail: string } {
  const list = (value: unknown) => (Array.isArray(value) ? value.join(", ") : "");
  // nightmill's checks: its reviews have an agent, the library's stages `org://`.
  if (
    typeof stage.uses === "string" &&
    stage.agent === undefined &&
    !stage.uses.startsWith("org://")
  ) {
    return { kind: "check", detail: stage.uses };
  }
  if (typeof stage.uses === "string") return { kind: "library", detail: stage.uses };
  if (typeof stage.kind === "string") {
    if (stage.kind === "check" && typeof stage.image === "string") {
      const image = stage.image.split("@")[0]?.split("/").at(-1) ?? stage.image;
      return { kind: "check", detail: image };
    }
    return { kind: stage.kind, detail: stage.kind === "notify" ? list(stage.to) : "" };
  }
  if (stage.suites !== undefined) return { kind: "tests", detail: list(stage.suites) };
  if (stage.environments !== undefined) {
    const names = Array.isArray(stage.environments)
      ? stage.environments.flatMap((each) =>
          typeof each === "object" && each !== null && "name" in each ? [String(each.name)] : [],
        )
      : [];
    return { kind: "deploy", detail: names.join(", ") };
  }
  if (typeof stage.agent === "string") {
    return { kind: "agent", detail: stage.verifies ? `${stage.agent}, verifies` : stage.agent };
  }
  return { kind: "stage", detail: "" };
}

/**
 * The flow as written, as nodes and edges to draw: the stages, `start` and
 * `end`, and a node for each set of stages side by side the edges name.
 */
export function drawn(draft: FlowDraft): {
  nodes: { id: string; type: "start" | "end" | "stage" | "group"; members: string[] }[];
  edges: DraftEdge[];
} {
  const edges = edgesOf(draft);
  const groups = new Map<string, string[]>();
  for (const edge of edges) {
    for (const end of [edge.from, edge.to]) {
      if (end.length > 1) groups.set(endKey(end), end);
    }
  }
  const grouped = new Set([...groups.values()].flat());
  return {
    nodes: [
      { id: "start", type: "start", members: [] },
      ...Object.keys(draft.stages)
        .filter((name) => !grouped.has(name))
        .map((name) => ({ id: name, type: "stage" as const, members: [name] })),
      ...[...groups].map(([id, members]) => ({ id, type: "group" as const, members })),
      { id: "end", type: "end", members: [] },
    ],
    edges,
  };
}

/** A condition as written, in words: labels as such; anything else as it is written. */
export function whenWords(when: unknown): string {
  if (typeof when !== "object" || when === null) return "a condition";
  const { labels, ...rest } = when as { labels?: unknown };
  if (Array.isArray(labels) && Object.keys(rest).length === 0) {
    return `${labels.length === 1 ? "label" : "labels"} ${labels.join(" or ")}`;
  }
  return JSON.stringify(when).replaceAll('"', "");
}

/** The flow as written, as a picture to draw in the editor: it runs as the server says. */
export function draftPicture(draft: FlowDraft): {
  nodes: {
    id: string;
    type: "start" | "end" | "stage" | "group";
    stage?: { name: string; kind: string; detail: string; when?: string; from?: string };
    members?: { name: string; kind: string; detail: string }[];
    join?: "all" | "any";
  }[];
  edges: { from: string; to: string; on: "passed" | "failed"; when?: string }[];
} {
  const { nodes, edges } = drawn(draft);
  const boxOf = (key: string) =>
    nodes.find((node) => node.type === "group" && node.members.includes(key))?.id ?? key;
  const stageOf = (name: string) => {
    const stage = draft.stages[name] ?? {};
    const when = stage.when === undefined ? undefined : whenWords(stage.when);
    return { name, ...stageWords(stage), ...(when !== undefined && { when }) };
  };
  return {
    nodes: nodes.map((node) =>
      node.type === "stage"
        ? { id: node.id, type: "stage", stage: stageOf(node.id) }
        : node.type === "group"
          ? {
              id: node.id,
              type: "group",
              members: node.members.map(stageOf),
              join:
                edges.find((edge) => endKey(edge.from) === node.id && edge.join !== undefined)
                  ?.join ?? "all",
            }
          : { id: node.id, type: node.type },
    ),
    // A stage side by side with others is drawn in their box: its edges start and end there.
    edges: edges.map((edge) => ({
      from: boxOf(endKey(edge.from)),
      to: boxOf(endKey(edge.to)),
      on: edge.on,
      ...(edge.when !== undefined && { when: whenWords(edge.when) }),
    })),
  };
}
