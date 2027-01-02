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
};

const STAGE_WIDTH = 220;
const LINE = 16;

/** The lines a stage shows below its name. */
function linesOf(stage: PictureStage): number {
  return [stage.detail, stage.when, stage.from].filter(Boolean).length;
}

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
type StageData = { stage: PictureStage; wrong: boolean } & Editing;
type GroupData = { members: PictureStage[]; join: "all" | "any"; wrong: Set<string> } & Editing;
type EndData = { type: "start" | "end" } & Editing;

/**
 * Where each node goes: top to bottom along the ways work passes; the ways
 * back, where failed work goes, do not move anything.
 */
export function layout(
  picture: FlowPicture,
  wrong: ReadonlySet<string> = new Set(),
  editing?: { chosen?: string | undefined; chosenEdge?: number | undefined },
): { nodes: Node[]; edges: Edge[]; width: number; height: number } {
  const editable = editing !== undefined;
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
    const color =
      editing?.chosenEdge === index
        ? "var(--primary)"
        : failed
          ? "var(--destructive)"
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

function StageLines({ stage }: { stage: PictureStage }) {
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
    </>
  );
}

function StageNode({ data }: NodeProps<Node<StageData>>) {
  return (
    <div
      className={`h-full rounded-md border bg-card px-3 py-2 text-left ${data.chosen ? "ring-2 ring-primary" : ""} ${data.editable ? "cursor-pointer" : ""} ${data.wrong ? "border-destructive" : "border-border"}`}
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
            className={`rounded-md border bg-card px-3 py-1.5 ${data.wrong.has(member.name) ? "border-destructive" : "border-border"}`}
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
}: {
  picture: FlowPicture;
  wrong?: ReadonlySet<string>;
}) {
  const { nodes, edges, height } = layout(picture, wrong);
  const back = picture.edges.some(({ on }) => on === "failed");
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
        <span className="text-info">Blue: only for tickets of which it holds</span>
      </figcaption>
    </figure>
  );
}
