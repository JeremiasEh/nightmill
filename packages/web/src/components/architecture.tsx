import type {
  ArchitectureDelta,
  ElementChange,
  ModelView,
  RelationChange,
} from "@nightmill/server/api";
import { Badge, type Tone } from "./ui/badge.js";
import { Card } from "./ui/card.js";

type Change = ElementChange["change"];

const CHANGE: Record<Change, [label: string, tone: Tone, stroke: string]> = {
  added: ["Added", "success", "stroke-success"],
  changed: ["Changed", "warning", "stroke-warning"],
  removed: ["Removed", "destructive", "stroke-destructive"],
};

function Breaches({ breaches }: { breaches: NonNullable<ArchitectureDelta["breaches"]> }) {
  return (
    <ul className="list-disc space-y-1 pl-5">
      {breaches.map(({ rule, because, relation, title }) => (
        <li key={`${rule} ${relation}`}>
          <span className="font-mono text-xs">{relation}</span>
          {title && ` (${title})`}: not <span className="font-mono text-xs">{rule}</span>, because{" "}
          {because}
        </li>
      ))}
    </ul>
  );
}

/** What a ticket changes in the project's LikeC4 model, in words and drawn. */
export function Architecture({ delta }: { delta: ArchitectureDelta }) {
  const { elements, relations, views, errors, breaches = [] } = delta;
  const brought = breaches.filter((breach) => !breach.before);
  const kept = breaches.filter((breach) => breach.before);
  const count = (change: Change) =>
    elements.filter((element) => element.change === change).length +
    relations.filter((relation) => relation.change === change).length;
  const summary = (["added", "changed", "removed"] as const)
    .map((change) => [count(change), change] as const)
    .filter(([n]) => n > 0)
    .map(([n, change]) => `${n} ${change}`)
    .join(", ");
  return (
    <section aria-labelledby="architecture" className="space-y-3">
      <div className="flex flex-wrap items-baseline gap-x-4 gap-y-1">
        <h2 id="architecture" className="font-medium">
          Architecture
        </h2>
        <span className="text-muted-foreground text-sm">
          {summary || "The model changed, but no element or relation in it"}
        </span>
      </div>
      {errors.length > 0 && (
        <Card role="alert" className="p-3 text-sm">
          <p className="mb-1 text-destructive">The model has errors:</p>
          <ul className="list-disc space-y-1 pl-5 font-mono text-xs">
            {errors.map((error) => (
              <li key={error} className="break-words">
                {error}
              </li>
            ))}
          </ul>
        </Card>
      )}
      {brought.length > 0 && (
        <Card role="alert" className="p-3 text-sm">
          <p className="mb-1 text-destructive">
            The change brings relations that the project's rules forbid:
          </p>
          <Breaches breaches={brought} />
        </Card>
      )}
      {kept.length > 0 && (
        <Card className="p-3 text-sm">
          <p className="mb-1 text-muted-foreground">
            The model already had these relations that the rules forbid:
          </p>
          <Breaches breaches={kept} />
        </Card>
      )}
      {(elements.length > 0 || relations.length > 0) && (
        <Card>
          <ul className="divide-y text-sm">
            {elements.map((element) => (
              <ChangeItem
                key={`e ${element.id}`}
                change={element.change}
                name={element.title}
                detail={`${element.kind} ${element.id}`}
                fields={element.fields}
              />
            ))}
            {relations.map((relation) => (
              <ChangeItem
                key={`r ${relation.id}`}
                change={relation.change}
                name={`${relation.source} → ${relation.target}`}
                detail={relation.title ?? "relation"}
                fields={relation.fields}
              />
            ))}
          </ul>
        </Card>
      )}
      {views.map((view) => (
        <figure key={view.id} className="space-y-2">
          <figcaption className="text-sm">
            View <span className="font-medium">{view.title}</span>
          </figcaption>
          <div className="grid gap-3 md:grid-cols-2">
            <Diagram label="Before" view={view.before} delta={delta} side="before" />
            <Diagram label="After" view={view.after} delta={delta} side="after" />
          </div>
        </figure>
      ))}
    </section>
  );
}

function ChangeItem({
  change,
  name,
  detail,
  fields,
}: {
  change: Change;
  name: string;
  detail: string;
  fields: ElementChange["fields"];
}) {
  const [label, tone] = CHANGE[change];
  return (
    <li className="flex items-start gap-3 px-3 py-2">
      <Badge tone={tone}>{label}</Badge>
      <div className="min-w-0 break-words">
        <p>
          {name} <span className="text-muted-foreground">{detail}</span>
        </p>
        {fields.map(({ field, before, after }) => (
          <p key={field} className="text-muted-foreground">
            {field}: {before ?? "none"} → {after ?? "none"}
          </p>
        ))}
      </div>
    </li>
  );
}

/** Where the line runs: a start, then three points for each Bézier segment. */
function edgePath(points: [number, number][]) {
  const [first, ...rest] = points;
  if (first === undefined) return "";
  const at = ([x, y]: [number, number]) => `${x},${y}`;
  const curve = rest.length % 3 === 0;
  return `M${at(first)} ${curve ? "C" : "L"}${rest.map(at).join(" ")}`;
}

/** The change that shows on this side: what is new after, what is gone before. */
function marked(
  side: "before" | "after",
  changes: readonly (ElementChange | RelationChange)[],
  ids: readonly string[],
): Change | undefined {
  const shown = (change: Change) =>
    side === "before" ? change === "removed" : change !== "removed";
  return changes.find(({ id, change }) => ids.includes(id) && shown(change))?.change;
}

function Diagram({
  label,
  view,
  delta,
  side,
}: {
  label: string;
  view: ModelView | null;
  delta: ArchitectureDelta;
  side: "before" | "after";
}) {
  if (view === null) {
    return (
      <Card className="p-3 text-muted-foreground text-sm">
        {label}: {side === "before" ? "a new view" : "the view is gone"}
      </Card>
    );
  }
  const parents = new Set(view.nodes.flatMap(({ parent }) => (parent === null ? [] : [parent])));
  const pad = 16;
  return (
    <Card className="overflow-hidden p-2">
      <p className="mb-1 text-muted-foreground text-xs">
        {label}
        {view.layout === "manual" && ", as arranged by hand"}
        {view.layout === "outdated" &&
          ": laid out automatically, because the layout arranged by hand no longer shows all of it"}
      </p>
      <svg
        role="img"
        aria-label={`${view.title}, ${label.toLowerCase()}`}
        viewBox={`${-pad} ${-pad} ${view.width + 2 * pad} ${view.height + 2 * pad}`}
        className="h-auto max-h-[32rem] w-full"
      >
        <defs>
          <marker
            id={`arrow-${side}-${view.id}`}
            viewBox="0 0 10 10"
            refX="9"
            refY="5"
            markerUnits="userSpaceOnUse"
            markerWidth="12"
            markerHeight="12"
            orient="auto-start-reverse"
          >
            <path d="M0,0 L10,5 L0,10 z" className="fill-muted-foreground" />
          </marker>
        </defs>
        {view.nodes.map((node) => {
          const change = marked(side, delta.elements, [node.element]);
          const outer = parents.has(node.element);
          const stroke = change ? CHANGE[change][2] : "stroke-border";
          return (
            <g key={node.element} data-change={change}>
              <title>{`${node.title} (${node.kind})${change ? `: ${change}` : ""}`}</title>
              <rect
                x={node.x}
                y={node.y}
                width={node.width}
                height={node.height}
                rx={outer ? 4 : 8}
                className={`${outer ? "fill-transparent" : "fill-muted"} ${stroke}`}
                strokeWidth={change ? 4 : 1.5}
                strokeDasharray={outer || change === "removed" ? "8 6" : undefined}
              />
              {outer ? (
                <text x={node.x + 12} y={node.y + 24} className="fill-muted-foreground text-[15px]">
                  {node.title}
                </text>
              ) : (
                <>
                  <text
                    x={node.x + node.width / 2}
                    y={node.y + node.height / 2}
                    textAnchor="middle"
                    className="fill-foreground font-medium text-[20px]"
                  >
                    {node.title}
                  </text>
                  <text
                    x={node.x + node.width / 2}
                    y={node.y + node.height / 2 + 26}
                    textAnchor="middle"
                    className="fill-muted-foreground text-[14px]"
                  >
                    {node.technology ? `${node.kind} · ${node.technology}` : node.kind}
                  </text>
                </>
              )}
            </g>
          );
        })}
        {view.edges.map((edge) => {
          const change = marked(side, delta.relations, edge.relations);
          const middle = edge.points[Math.floor(edge.points.length / 2)];
          return (
            <g
              key={`${edge.source} ${edge.target} ${edge.relations.join(" ")}`}
              data-change={change}
            >
              <path
                d={edgePath(edge.points)}
                fill="none"
                className={change ? CHANGE[change][2] : "stroke-muted-foreground"}
                strokeWidth={change ? 3 : 1.5}
                strokeDasharray={change === "removed" ? "8 6" : undefined}
                markerEnd={`url(#arrow-${side}-${view.id})`}
              />
              {edge.label && middle && (
                <text x={middle[0] + 6} y={middle[1]} className="fill-muted-foreground text-[14px]">
                  {edge.label}
                </text>
              )}
            </g>
          );
        })}
      </svg>
    </Card>
  );
}
