import "@xyflow/react/dist/base.css";
import dagre from "@dagrejs/dagre";
import type { FlowPicture, PictureNode, PictureStage } from "@nightmill/server/api";
import {
  BaseEdge,
  Controls,
  type Edge,
  type EdgeProps,
  Handle,
  MarkerType,
  type Node,
  type NodeProps,
  Position,
  ReactFlow,
} from "@xyflow/react";

/** A stage's kind, in a word; the editor's own words, such as `library`, as they are. */
const KIND: Record<string, string> = {
  agent: "agent",
  tests: "tests",
  deploy: "deploy",
  manual: "person",
  command: "command",
  merge: "merge",
  approval: "approval",
  review: "review",
  risk: "risk",
  notify: "notify",
  check: "check",
  external: "external",
};

const STAGE_WIDTH = 220;
const LINE = 16;

/** The lines a stage shows below its name. */
/** How far a ticket got in a stage, for the ticket's page. */
export type Progress = Record<
  string,
  {
    state: "done" | "skipped" | "working" | "waiting" | "failed" | "next" | "unreached";
    status: string;
  }
>;
type Shown = PictureStage & { progress?: Progress[string] | undefined };

function linesOf(stage: Shown): number {
  return [stage.detail, stage.when, stage.from, stage.progress].filter(Boolean).length;
}

/** The stages with how far the ticket got in each. */
function withProgress(picture: FlowPicture, progress: Progress | undefined): FlowPicture {
  if (progress === undefined) return picture;
  const shown = (stage: PictureStage): Shown => ({ ...stage, progress: progress[stage.name] });
  return {
    ...picture,
    nodes: picture.nodes.map((node) => ({
      ...node,
      ...(node.stage && { stage: shown(node.stage) }),
      ...(node.members && { members: node.members.map(shown) }),
    })),
  };
}

/**
 * Ways from or to a stage that runs side by side with others start and end at
 * their box: the engine names the stage itself, such as tests failing back.
 * Edges keep their places, which the editor chooses them by.
 */
function inBoxes(picture: FlowPicture): FlowPicture {
  const box = new Map(
    picture.nodes.flatMap((node) => (node.members ?? []).map(({ name }) => [name, node.id])),
  );
  if (box.size === 0) return picture;
  return {
    ...picture,
    edges: picture.edges.map((edge) => ({
      ...edge,
      from: box.get(edge.from) ?? edge.from,
      to: box.get(edge.to) ?? edge.to,
    })),
  };
}

/** The look of a stage by how far the ticket got in it. */
const PROGRESS_LOOK: Record<Progress[string]["state"], { border: string; text: string }> = {
  done: { border: "border-success", text: "text-success" },
  working: { border: "border-info", text: "text-info" },
  waiting: { border: "border-primary", text: "text-primary" },
  failed: { border: "border-destructive", text: "text-destructive" },
  skipped: { border: "border-dashed border-border opacity-70", text: "text-muted-foreground" },
  next: { border: "border-dashed border-border", text: "text-muted-foreground" },
  unreached: { border: "border-dashed border-border opacity-70", text: "text-muted-foreground" },
};

function sizeOf(node: PictureNode): { width: number; height: number } {
  if (node.type === "start" || node.type === "end") return { width: 96, height: 32 };
  if (node.type === "group") {
    const members = node.members ?? [];
    return {
      width: STAGE_WIDTH + 24,
      height:
        36 +
        members.reduce((sum, member) => sum + 36 + linesOf(member) * LINE, 0) +
        8 * members.length,
    };
  }
  return { width: STAGE_WIDTH, height: 36 + linesOf(node.stage as PictureStage) * LINE };
}

/** In the editor: handles to connect stages, and the one that is chosen. */
type Editing = { editable?: boolean; chosen?: boolean };
type StageData = { stage: Shown; wrong: boolean } & Editing;
type GroupData = { members: Shown[]; join: "all" | "any"; wrong: Set<string> } & Editing;
type EndData = { type: "start" | "end" } & Editing;

/**
 * Where each node goes: top to bottom along the ways work passes; the ways
 * back, where failed work goes, do not move anything.
 */
export function layout(
  given: FlowPicture,
  wrong: ReadonlySet<string> = new Set(),
  editing?: { chosen?: string | undefined; chosenEdge?: number | undefined },
  progress?: Progress,
): { nodes: Node[]; edges: Edge[]; width: number; height: number } {
  const editable = editing !== undefined;
  const picture = inBoxes(withProgress(given, progress));
  // Where the ticket went: from a stage it passed to one it reached.
  const passed = (id: string) =>
    id === "@start" ||
    (() => {
      const node = picture.nodes.find((each) => each.id === id);
      const stages = node?.stage ? [node.stage] : (node?.members ?? []);
      return (
        stages.length > 0 &&
        stages.every((stage) => {
          const state = progress?.[stage.name]?.state;
          return state === "done" || state === "skipped";
        })
      );
    })();
  const reached = (id: string) =>
    id === "@end"
      ? picture.nodes.length > 0 &&
        progress !== undefined &&
        Object.values(progress).every(({ state }) => state === "done" || state === "skipped")
      : (() => {
          const node = picture.nodes.find((each) => each.id === id);
          const stages = node?.stage ? [node.stage] : (node?.members ?? []);
          return stages.some((stage) => {
            const state = progress?.[stage.name]?.state;
            return state !== undefined && state !== "next" && state !== "unreached";
          });
        })();
  const graph = new dagre.graphlib.Graph({ multigraph: true });
  graph.setGraph({ rankdir: "TB", nodesep: 36, ranksep: 44, marginx: 8, marginy: 8 });
  graph.setDefaultEdgeLabel(() => ({}));
  for (const node of picture.nodes) graph.setNode(node.id, sizeOf(node));
  picture.edges.forEach((edge, index) => {
    if (edge.on === "passed" && graph.hasNode(edge.from) && graph.hasNode(edge.to)) {
      graph.setEdge(
        edge.from,
        edge.to,
        edge.when ? { label: edge.when, width: 120, height: 20, labelpos: "c" } : {},
        String(index),
      );
    }
  });
  dagre.layout(graph);
  const nodes = picture.nodes.map((node): Node => {
    const { x, y, width, height } = graph.node(node.id) as {
      x: number;
      y: number;
      width: number;
      height: number;
    };
    const position = { x: x - width / 2, y: y - height / 2 };
    const common = { id: node.id, position, width, height, draggable: false, selectable: false };
    const chosen = editing?.chosen === node.id;
    if (node.type === "start" || node.type === "end") {
      return { ...common, type: "end", data: { type: node.type, editable } satisfies EndData };
    }
    if (node.type === "group") {
      return {
        ...common,
        type: "group",
        data: {
          members: node.members ?? [],
          join: node.join ?? "all",
          wrong: new Set(wrong),
          editable,
          chosen,
        } satisfies GroupData,
      };
    }
    const stage = node.stage as PictureStage;
    return {
      ...common,
      type: "stage",
      data: { stage, wrong: wrong.has(stage.name), editable, chosen } satisfies StageData,
    };
  });
  const known = new Set(picture.nodes.map(({ id }) => id));
  const edges = picture.edges.flatMap((edge, index): Edge[] => {
    // An edge to a stage that is not there is drawn once it is.
    if (!known.has(edge.from) || !known.has(edge.to)) return [];
    const failed = edge.on === "failed";
    const taken = progress !== undefined && !failed && passed(edge.from) && reached(edge.to);
    const color =
      editing?.chosenEdge === index
        ? "var(--primary)"
        : failed
          ? "var(--destructive)"
          : taken
            ? "var(--success)"
            : "var(--muted-foreground)";
    const common = {
      id: `${index}`,
      source: edge.from,
      target: edge.to,
      markerEnd: { type: MarkerType.ArrowClosed, color, width: 14, height: 14 },
      focusable: false,
      selectable: false,
      ...(editable && { interactionWidth: 16 }),
    };
    if (failed) {
      // Where failed work goes back: beside the stages, and fainter than the way on.
      return [
        {
          ...common,
          sourceHandle: "back-out",
          targetHandle: "back-in",
          style: { stroke: color, strokeWidth: 1, strokeDasharray: "4 4", opacity: 0.7 },
        },
      ];
    }
    // Along the way dagre found around the stages, with the condition where it placed it.
    const route = graph.edge({ v: edge.from, w: edge.to, name: String(index) }) as
      | { points?: { x: number; y: number }[]; x?: number; y?: number }
      | undefined;
    return [
      {
        ...common,
        type: "routed",
        style: { stroke: color, strokeWidth: editing?.chosenEdge === index ? 2.5 : 1.5 },
        data: {
          points: route?.points ?? [],
          ...(edge.when && { label: edge.when, labelX: route?.x, labelY: route?.y }),
        } satisfies RoutedData,
      },
    ];
  });
  const { width = 0, height = 0 } = graph.graph() as { width?: number; height?: number };
  return { nodes, edges, width, height };
}

const hidden = "!h-1 !w-1 !min-w-0 !border-0 !bg-transparent";
/** In the editor: a dot to drag a way from; amber for the way on, red for the way back. */
const onward = "!h-3 !w-3 !rounded-full !border-2 !border-card !bg-primary";
const backward = "!h-3 !w-3 !rounded-full !border-2 !border-card !bg-destructive";

function Ends({
  editable = false,
  type,
}: {
  editable?: boolean | undefined;
  type?: "start" | "end" | undefined;
}) {
  if (!editable) {
    return (
      <>
        <Handle type="target" position={Position.Top} className={hidden} isConnectable={false} />
        <Handle type="source" position={Position.Bottom} className={hidden} isConnectable={false} />
        <Handle
          id="back-out"
          type="source"
          position={Position.Right}
          className={hidden}
          isConnectable={false}
        />
        <Handle
          id="back-in"
          type="target"
          position={Position.Right}
          className={hidden}
          isConnectable={false}
        />
      </>
    );
  }
  // Nothing leads back to `start`, nothing comes after `end`, and neither fails.
  return (
    <>
      {type !== "start" && (
        <Handle
          type="target"
          position={Position.Top}
          className={hidden}
          isConnectableStart={false}
        />
      )}
      {type !== "end" && (
        <Handle
          type="source"
          position={Position.Bottom}
          className={onward}
          title="Drag to where the work goes once it passed"
        />
      )}
      {type === undefined && (
        <>
          <Handle
            id="back-out"
            type="source"
            position={Position.Right}
            className={backward}
            title="Drag to where failed work goes back"
          />
          <Handle
            id="back-in"
            type="target"
            position={Position.Right}
            className={hidden}
            isConnectableStart={false}
          />
        </>
      )}
    </>
  );
}

function StageLines({ stage }: { stage: Shown }) {
  return (
    <>
      <div className="flex items-baseline gap-2">
        <span className="truncate font-medium text-sm">{stage.name}</span>
        <span className="ml-auto font-mono text-muted-foreground text-xs">
          {KIND[stage.kind] ?? stage.kind}
        </span>
      </div>
      {stage.detail && <div className="truncate text-muted-foreground text-xs">{stage.detail}</div>}
      {stage.when && <div className="truncate text-info text-xs">only if {stage.when}</div>}
      {stage.from && (
        <div className="truncate font-mono text-muted-foreground text-xs">{stage.from}</div>
      )}
      {stage.progress && (
        <div className={`truncate text-xs ${PROGRESS_LOOK[stage.progress.state].text}`}>
          {stage.progress.status}
        </div>
      )}
    </>
  );
}

/** A stage's border: red where something is wrong with it, else by how far the ticket got. */
function lookOf(stage: Shown, wrong: boolean): string {
  if (wrong) return "border-destructive";
  return stage.progress ? PROGRESS_LOOK[stage.progress.state].border : "border-border";
}

function StageNode({ data }: NodeProps<Node<StageData>>) {
  return (
    <div
      className={`h-full rounded-md border bg-card px-3 py-2 text-left ${data.chosen ? "ring-2 ring-primary" : ""} ${data.editable ? "cursor-pointer" : ""} ${lookOf(data.stage, data.wrong)}`}
    >
      <Ends editable={data.editable} />
      <StageLines stage={data.stage} />
    </div>
  );
}

function GroupNode({ data }: NodeProps<Node<GroupData>>) {
  return (
    <div
      className={`h-full rounded-md border border-border border-dashed bg-muted/50 p-2 text-left ${data.chosen ? "ring-2 ring-primary" : ""}`}
    >
      <Ends editable={data.editable} />
      <div className="mb-1 text-muted-foreground text-xs">
        Side by side: {data.join === "all" ? "on once all passed" : "on once one passed"}
      </div>
      <div className="space-y-2">
        {data.members.map((member) => (
          <div
            key={member.name}
            className={`rounded-md border bg-card px-3 py-1.5 ${lookOf(member, data.wrong.has(member.name))}`}
          >
            <StageLines stage={member} />
          </div>
        ))}
      </div>
    </div>
  );
}

function EndNode({ data }: NodeProps<Node<EndData>>) {
  return (
    <div className="flex h-full items-center justify-center rounded-full border border-border bg-muted font-mono text-muted-foreground text-xs">
      <Ends editable={data.editable} type={data.type} />
      {data.type === "start" ? "start" : "end"}
    </div>
  );
}

type RoutedData = {
  points: { x: number; y: number }[];
  label?: string;
  labelX?: number | undefined;
  labelY?: number | undefined;
};

/** A path through the points, with its corners rounded. */
function pathThrough(points: readonly { x: number; y: number }[]): string {
  const [first, ...rest] = points;
  if (first === undefined) return "";
  let path = `M ${first.x} ${first.y}`;
  rest.forEach((point, index) => {
    const after = rest[index + 1];
    if (after === undefined) {
      path += ` L ${point.x} ${point.y}`;
      return;
    }
    // Round the corner: a curve through the point, from and to halfway along its sides.
    const before = index === 0 ? first : (rest[index - 1] as { x: number; y: number });
    const from = { x: (before.x + point.x) / 2, y: (before.y + point.y) / 2 };
    const to = { x: (point.x + after.x) / 2, y: (point.y + after.y) / 2 };
    path += ` L ${from.x} ${from.y} Q ${point.x} ${point.y} ${to.x} ${to.y}`;
  });
  return path;
}

function RoutedEdge({
  data,
  style,
  markerEnd,
  sourceX,
  sourceY,
  targetX,
  targetY,
}: EdgeProps<Edge<RoutedData>>) {
  const points = data?.points ?? [];
  const path =
    points.length > 1 ? pathThrough(points) : `M ${sourceX} ${sourceY} L ${targetX} ${targetY}`;
  return (
    <BaseEdge
      path={path}
      {...(style && { style })}
      {...(markerEnd && { markerEnd })}
      {...(data?.label && {
        label: data.label,
        labelX: data.labelX ?? (sourceX + targetX) / 2,
        labelY: data.labelY ?? (sourceY + targetY) / 2,
        labelStyle: { fill: "var(--info)", fontSize: 11 },
        labelShowBg: true,
        labelBgStyle: { fill: "var(--card)" },
        labelBgPadding: [4, 2] as [number, number],
        labelBgBorderRadius: 3,
      })}
    />
  );
}

export const NODE_TYPES = { stage: StageNode, group: GroupNode, end: EndNode };
export const EDGE_TYPES = { routed: RoutedEdge };

/** The stages in the order they are drawn, for those who do not see the picture. */
export function summaryOf(picture: FlowPicture): string {
  const names = picture.nodes.flatMap((node) =>
    node.type === "stage" && node.stage
      ? [node.stage.name]
      : node.type === "group"
        ? [`${(node.members ?? []).map(({ name }) => name).join(" and ")} side by side`]
        : [],
  );
  return `The flow: ${names.join(", then ")}.`;
}

/**
 * A flow as a picture, to look at: zoom and move it, but change nothing.
 * Stages named in `wrong` are marked.
 */
export default function FlowPictureView({
  picture,
  wrong,
  progress,
}: {
  picture: FlowPicture;
  wrong?: ReadonlySet<string>;
  /** On the ticket's page: how far it got in each stage. */
  progress?: Progress;
}) {
  const { nodes, edges, height } = layout(picture, wrong, undefined, progress);
  const back = picture.edges.some(({ on }) => on === "failed");
  const conditional =
    picture.edges.some(({ when }) => when !== undefined) ||
    picture.nodes.some(
      (node) =>
        node.stage?.when !== undefined ||
        (node.members ?? []).some(({ when }) => when !== undefined),
    );
  return (
    <figure className="mt-2">
      <div
        className="rounded-md border border-border"
        style={{ height: Math.min(Math.max(height + 32, 160), 720) }}
        role="img"
        aria-label={summaryOf(picture)}
      >
        <ReactFlow
          nodes={nodes}
          edges={edges}
          nodeTypes={NODE_TYPES}
          edgeTypes={EDGE_TYPES}
          fitView
          fitViewOptions={{ padding: 0.08, maxZoom: 1 }}
          minZoom={0.2}
          nodesDraggable={false}
          nodesConnectable={false}
          nodesFocusable={false}
          edgesFocusable={false}
          elementsSelectable={false}
          zoomOnScroll={false}
          preventScrolling={false}
        >
          <Controls showInteractive={false} />
        </ReactFlow>
      </div>
      <figcaption className="mt-1 flex flex-wrap gap-x-4 text-muted-foreground text-xs">
        <span>Arrows: where work goes once a stage passed</span>
        {back && (
          <span className="text-destructive">
            Dashed: where it goes back when a stage finds it wanting
          </span>
        )}
        {conditional && <span className="text-info">Blue: only for tickets of which it holds</span>}
        {progress && <span className="text-success">Green: the way this ticket went</span>}
      </figcaption>
    </figure>
  );
}
