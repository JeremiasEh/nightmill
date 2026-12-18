/**
 * Reads a LikeC4 model in a worker thread, so that a model an agent wrote can
 * neither block the server nor take its memory: the caller stops it after a
 * time. Gets the files as `workerData`, posts a `RawModel` back.
 *
 * Runs as plain JavaScript once built, and from its TypeScript source under
 * the tests, so it imports no module of its own package.
 */
import { parentPort, workerData } from "node:worker_threads";
import { fromSources } from "@likec4/language-services";

/** What `read.ts` turns into an `ArchitectureModel`. */
export interface RawModel {
  elements: {
    id: string;
    kind: string;
    title: string;
    description: string | null;
    technology: string | null;
    tags: string[];
  }[];
  /** LikeC4's own ids, in `ref`; they change with the model. */
  relations: {
    ref: string;
    source: string;
    target: string;
    title: string | null;
    description: string | null;
    technology: string | null;
    kind: string | null;
  }[];
  views: {
    id: string;
    title: string;
    width: number;
    height: number;
    nodes: {
      id: string;
      element: string;
      parent: string | null;
      title: string;
      kind: string;
      technology: string | null;
      x: number;
      y: number;
      width: number;
      height: number;
    }[];
    edges: {
      source: string;
      target: string;
      label: string | null;
      relations: string[];
      points: [number, number][];
    }[];
  }[];
  errors: string[];
}

const text = (value: unknown): string | null => {
  if (typeof value === "string") return value || null;
  if (value && typeof value === "object") {
    const { txt, md } = value as { txt?: unknown; md?: unknown };
    if (typeof txt === "string") return txt || null;
    if (typeof md === "string") return md || null;
  }
  return null;
};

async function read(sources: Record<string, string>): Promise<RawModel> {
  const likec4 = await fromSources(sources, { printErrors: false });
  try {
    const errors = likec4
      .getErrors()
      .map(({ message, sourceFsPath, range }) => {
        const file = sourceFsPath.split("/").pop() ?? sourceFsPath;
        return `${file}:${range.start.line + 1}: ${message}`;
      })
      .slice(0, 20);
    const model = await likec4.layoutedModel();
    const elements = [...model.elements()].map(({ id, kind, title, $element }) => ({
      id,
      kind,
      title,
      description: text($element.description),
      technology: text($element.technology),
      tags: [...($element.tags ?? [])],
    }));
    const relations = [...model.relationships()].map(({ id, source, target, $relationship }) => ({
      ref: id,
      source: source.id,
      target: target.id,
      title: text($relationship.title),
      description: text($relationship.description),
      technology: text($relationship.technology),
      kind: text($relationship.kind),
    }));
    const views = [...model.views()]
      .filter((view) => view.$view._type === "element")
      .map(({ $view }) => {
        const elementOf = new Map(
          $view.nodes.map((node) => [node.id, String(node.modelRef ?? node.id)]),
        );
        return {
          id: $view.id,
          title: text($view.title) ?? $view.id,
          width: $view.bounds.x + $view.bounds.width,
          height: $view.bounds.y + $view.bounds.height,
          nodes: $view.nodes.map((node) => ({
            id: node.id,
            element: elementOf.get(node.id) ?? node.id,
            parent: node.parent === null ? null : (elementOf.get(node.parent) ?? node.parent),
            title: node.title,
            kind: node.kind,
            technology: text(node.technology),
            x: node.x,
            y: node.y,
            width: node.width,
            height: node.height,
          })),
          edges: $view.edges.map((edge) => ({
            source: elementOf.get(edge.source) ?? edge.source,
            target: elementOf.get(edge.target) ?? edge.target,
            label: text(edge.label),
            relations: [...edge.relations],
            points: edge.points.map(([x, y]) => [x, y] as [number, number]),
          })),
        };
      });
    return { elements, relations, views, errors };
  } finally {
    await likec4.dispose();
  }
}

read(workerData as Record<string, string>).then(
  (model) => parentPort?.postMessage({ model }),
  (error: unknown) =>
    parentPort?.postMessage({ error: error instanceof Error ? error.message : String(error) }),
);
