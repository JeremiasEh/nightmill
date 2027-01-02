import type { FlowPicture } from "@nightmill/server/api";
import { type Connection, Controls, ReactFlow } from "@xyflow/react";
import { draftPicture, edgesOf, type FlowDraft, namesOfKey } from "../../lib/flow-model.js";
import { EDGE_TYPES, layout, NODE_TYPES, summaryOf } from "./picture.js";

export type Chosen = { type: "stage"; name: string } | { type: "edge"; index: number } | undefined;

/**
 * The flow as written, to change: click a stage or an edge to change it in the
 * panel beside, drag from a stage's lower dot to where the work goes once it
 * passed, and from its red dot to where failed work goes back.
 */
export default function FlowCanvas({
  draft,
  wrong,
  chosen,
  onChoose,
  onConnect,
}: {
  draft: FlowDraft;
  wrong: ReadonlySet<string>;
  chosen: Chosen;
  onChoose: (chosen: Chosen) => void;
  onConnect: (from: string[], to: string[], on: "passed" | "failed") => void;
}) {
  const picture = draftPicture(draft) as FlowPicture;
  const indexes = edgesOf(draft).map(({ index }) => index);
  const { nodes, edges, height } = layout(picture, wrong, {
    chosen: chosen?.type === "stage" ? chosen.name : undefined,
    chosenEdge: chosen?.type === "edge" ? indexes.indexOf(chosen.index) : undefined,
  });
  const connect = ({ source, target, sourceHandle }: Connection) => {
    if (source === target) return;
    onConnect(
      namesOfKey(source),
      namesOfKey(target),
      sourceHandle === "back-out" ? "failed" : "passed",
    );
  };
  return (
    <fieldset
      className="min-w-0 rounded-md border border-border"
      style={{ height: Math.min(Math.max(height + 48, 240), 720) }}
      aria-label={`The flow to change. ${summaryOf(picture)}`}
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
        nodesConnectable
        nodesFocusable={false}
        edgesFocusable={false}
        elementsSelectable={false}
        deleteKeyCode={null}
        zoomOnScroll={false}
        preventScrolling={false}
        onConnect={connect}
        onNodeClick={(_, node) =>
          onChoose(
            Object.hasOwn(draft.stages, node.id) ? { type: "stage", name: node.id } : undefined,
          )
        }
        onEdgeClick={(_, edge) => {
          const index = indexes[Number(edge.id)];
          onChoose(index === undefined ? undefined : { type: "edge", index });
        }}
        onPaneClick={() => onChoose(undefined)}
      >
        <Controls showInteractive={false} />
      </ReactFlow>
    </fieldset>
  );
}
