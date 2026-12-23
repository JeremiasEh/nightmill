/**
 * The architecture of a project as a LikeC4 model in its repository, and
 * what a ticket changes in it. Read by `read.ts`, compared here.
 */

/** Files of a LikeC4 model. Its config files are left out: they can run code. */
export const isModelFile = (path: string) => /\.(c4|likec4)$/i.test(path);

/** A layout of a view that someone arranged by hand in LikeC4: `.likec4/<view>.likec4.snap`. */
export const isLayoutFile = (path: string) => /(^|\/)\.likec4\/[^/]+\.likec4\.snap$/.test(path);

export interface ModelElement {
  /** Its full name, such as `shop.api`. */
  id: string;
  kind: string;
  title: string;
  description: string | null;
  technology: string | null;
  tags: string[];
}

export interface ModelRelation {
  /** `source -> target`, numbered from the second between the same two. */
  id: string;
  source: string;
  target: string;
  title: string | null;
  description: string | null;
  technology: string | null;
  kind: string | null;
}

export interface ViewNode {
  /** The element it shows. */
  element: string;
  /** The node that contains it in the view, if any. */
  parent: string | null;
  title: string;
  kind: string;
  technology: string | null;
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface ViewEdge {
  source: string;
  target: string;
  label: string | null;
  /** The relations it shows, by their `id`. */
  relations: string[];
  /** A start point, then three points for each cubic Bézier segment. */
  points: [number, number][];
}

/** A view of the model, laid out. Nodes are given by element, edges by the nodes they join. */
export interface ModelView {
  id: string;
  title: string;
  width: number;
  height: number;
  nodes: ViewNode[];
  edges: ViewEdge[];
  /**
   * `manual`: laid out as someone arranged it by hand. `outdated`: such a
   * layout exists but no longer fits the model, which would leave out what
   * is new, so the view is laid out automatically. Absent: automatically.
   */
  layout?: "manual" | "outdated";
}

export interface ArchitectureModel {
  elements: ModelElement[];
  relations: ModelRelation[];
  views: ModelView[];
  /** What keeps the model from being read, such as syntax errors, with file and line. */
  errors: string[];
}

export type ChangeKind = "added" | "changed" | "removed";

export interface FieldChange {
  field: string;
  before: string | null;
  after: string | null;
}

export interface ElementChange {
  id: string;
  change: ChangeKind;
  kind: string;
  title: string;
  /** For `changed`: what changed. */
  fields: FieldChange[];
}

export interface RelationChange {
  id: string;
  change: ChangeKind;
  source: string;
  target: string;
  title: string | null;
  fields: FieldChange[];
}

export interface ViewChange {
  id: string;
  title: string;
  /** The view before and after; null where it does not exist. */
  before: ModelView | null;
  after: ModelView | null;
}

/** A relation of the model after the change that a rule of `factory.yaml` forbids. */
export interface ArchitectureBreach {
  rule: string;
  because: string;
  relation: string;
  title: string | null;
  /** The model had it before the change, too. */
  before: boolean;
}

/** What a ticket changes in the architecture model. */
export interface ArchitectureDelta {
  elements: ElementChange[];
  relations: RelationChange[];
  /** The views that show something that changed. */
  views: ViewChange[];
  /** Why the model after the change cannot be read, or not wholly. */
  errors: string[];
  /** What the model after the change has that the project's rules forbid. */
  breaches?: ArchitectureBreach[];
}

/** Gives relations between the same two elements their own ids, in the model's order. */
export function relationIds<T extends { source: string; target: string }>(
  relations: readonly T[],
): (T & { id: string })[] {
  const seen = new Map<string, number>();
  return relations.map((relation) => {
    const pair = `${relation.source} -> ${relation.target}`;
    const count = (seen.get(pair) ?? 0) + 1;
    seen.set(pair, count);
    return { ...relation, id: count === 1 ? pair : `${pair} #${count}` };
  });
}

function fieldChanges<T>(before: T, after: T, fields: readonly (keyof T & string)[]) {
  const text = (value: unknown) =>
    value === null || value === undefined
      ? null
      : Array.isArray(value)
        ? value.join(", ") || null
        : String(value);
  return fields.flatMap((field) => {
    const [was, is] = [text(before[field]), text(after[field])];
    return was === is ? [] : [{ field, before: was, after: is }];
  });
}

const ELEMENT_FIELDS = ["kind", "title", "description", "technology", "tags"] as const;
const RELATION_FIELDS = ["title", "description", "technology", "kind"] as const;

interface Compared<T> {
  item: T;
  change: ChangeKind;
  fields: FieldChange[];
}

function compare<T extends { id: string }>(
  before: readonly T[],
  after: readonly T[],
  fields: readonly (keyof T & string)[],
): Compared<T>[] {
  const was = new Map(before.map((item) => [item.id, item]));
  const is = new Set(after.map(({ id }) => id));
  const changes = after.flatMap((item): Compared<T>[] => {
    const old = was.get(item.id);
    if (old === undefined) return [{ item, change: "added", fields: [] }];
    const changed = fieldChanges(old, item, fields);
    return changed.length === 0 ? [] : [{ item, change: "changed", fields: changed }];
  });
  const removed = before
    .filter(({ id }) => !is.has(id))
    .map((item): Compared<T> => ({ item, change: "removed", fields: [] }));
  return [...changes, ...removed];
}

/** What changed from one model to the other, and the views in which it shows. */
export function diffArchitecture(
  before: ArchitectureModel,
  after: ArchitectureModel,
): ArchitectureDelta {
  const elements = compare(before.elements, after.elements, ELEMENT_FIELDS).map(
    ({ item: { id, kind, title }, change, fields }) => ({ id, change, kind, title, fields }),
  );
  const relations = compare(before.relations, after.relations, RELATION_FIELDS).map(
    ({ item: { id, source, target, title }, change, fields }) => ({
      id,
      change,
      source,
      target,
      title,
      fields,
    }),
  );
  const touched = new Set(elements.map(({ id }) => id));
  const moved = new Set(relations.map(({ id }) => id));
  const shows = (view: ModelView | undefined) =>
    view !== undefined &&
    (view.nodes.some(({ element }) => touched.has(element)) ||
      view.edges.some((edge) => edge.relations.some((id) => moved.has(id))));
  const was = new Map(before.views.map((view) => [view.id, view]));
  const is = new Map(after.views.map((view) => [view.id, view]));
  const views = [...new Set([...is.keys(), ...was.keys()])].flatMap((id) => {
    const [old, current] = [was.get(id), is.get(id)];
    const changedLayout = JSON.stringify(old) !== JSON.stringify(current);
    if (!changedLayout || !(shows(old) || shows(current))) return [];
    const title = current?.title ?? old?.title ?? id;
    return [{ id, title, before: old ?? null, after: current ?? null }];
  });
  return { elements, relations, views, errors: after.errors };
}

export const EMPTY_MODEL: ArchitectureModel = {
  elements: [],
  relations: [],
  views: [],
  errors: [],
};
