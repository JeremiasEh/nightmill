import type { BudgetStatus, CostView, ProjectView } from "@nightmill/server/api";
import { useQuery } from "@tanstack/react-query";
import { getRouteApi, Link } from "@tanstack/react-router";
import { Message } from "../components/message.js";
import { PageHeader } from "../components/page-header.js";
import { Badge } from "../components/ui/badge.js";
import { Card } from "../components/ui/card.js";
import {
  COST_PERIODS,
  type CostPeriod,
  costsExportUrl,
  costsQuery,
  pricesQuery,
  projectsQuery,
} from "../lib/api.js";
import { formatCost, formatCount } from "../lib/format.js";
import { cn } from "../lib/utils.js";

const PERIODS: Record<CostPeriod, string> = { day: "Today", month: "This month", all: "All time" };
const BUDGETS: Record<BudgetStatus["period"], string> = { day: "today", month: "this month" };

const route = getRouteApi("/costs");

export function CostsPage() {
  const { period = "month" } = route.useSearch();
  const navigate = route.useNavigate();
  const projects = useQuery(projectsQuery);
  const costs = useQuery(costsQuery(period));
  const estimated = (useQuery(pricesQuery).data?.used ?? []).filter(
    (used) => used.source === "default",
  );
  const error = projects.error ?? costs.error;

  return (
    <>
      <PageHeader
        title="Costs"
        description="What the agents' runs cost, by project, stage and model, and how much of each budget is used."
        docs="web.md#costs"
        actions={
          <>
            <label className="flex items-center gap-2 text-sm">
              Period
              <select
                value={period}
                onChange={({ target }) =>
                  navigate({ search: { period: target.value as CostPeriod } })
                }
                className="h-9 rounded-md border bg-card px-2"
              >
                {COST_PERIODS.map((value) => (
                  <option key={value} value={value}>
                    {PERIODS[value]}
                  </option>
                ))}
              </select>
            </label>
            <a className="text-sm underline" href={costsExportUrl(period)} download>
              Download as CSV
            </a>
          </>
        }
      />
      <p className="mb-4 max-w-4xl text-muted-foreground text-sm">
        Runs, by the tokens they used and the <Link to="/prices">prices</Link> of their models, or
        as the agent reports, whichever is higher; with a subscription an estimate, not a bill. Days
        and months are in UTC.
      </p>
      {estimated.length > 0 && (
        <p role="alert" className="mb-4 max-w-4xl text-sm text-warning">
          No known price for {estimated.map((used) => used.model).join(", ")}: their costs are
          estimates at the default price. Set them under <Link to="/prices">Prices</Link>.
        </p>
      )}
      {error && <Message error>Cannot load everything: {error.message}</Message>}
      {!projects.data && !error && <Message>Loading…</Message>}
      {projects.data?.projects.length === 0 && <Message>There are no projects yet.</Message>}
      <div className="max-w-4xl space-y-6">
        {(costs.data?.budgets ?? []).length > 0 && (
          <section aria-labelledby="shared-budgets">
            <h2 id="shared-budgets" className="font-medium">
              Budgets above projects
            </h2>
            <div className="mt-1 space-y-1 text-sm">
              {costs.data?.budgets?.flatMap(({ scope, budgets }) =>
                budgets.map(({ period: limit, limitMicroUsd, spentMicroUsd }) => (
                  <p key={`${scope}-${limit}`} className="flex flex-wrap items-center gap-2">
                    <span>
                      {scope === "all projects" ? "All projects" : scope}:{" "}
                      {formatCost(spentMicroUsd)} of {formatCost(limitMicroUsd)} {BUDGETS[limit]}
                    </span>
                    {spentMicroUsd >= limitMicroUsd && <Badge tone="warning">Used up</Badge>}
                  </p>
                )),
              )}
            </div>
          </section>
        )}
        {projects.data?.projects.map((project) => (
          <ProjectCosts
            key={project.slug}
            project={project}
            costs={costs.data?.costs.filter((cost) => cost.project === project.slug)}
          />
        ))}
      </div>
    </>
  );
}

function ProjectCosts({
  project: { slug, name, budgets },
  costs,
}: {
  project: ProjectView;
  /** Undefined until they are loaded. */
  costs: CostView[] | undefined;
}) {
  return (
    <section aria-labelledby={`project-${slug}`}>
      <h2 id={`project-${slug}`} className="font-medium">
        {name}
      </h2>
      <div className="mt-1 mb-2 space-y-1 text-sm">
        {budgets.length === 0 && <p className="text-muted-foreground">No budget set.</p>}
        {budgets.map(({ period, limitMicroUsd, spentMicroUsd }) => (
          <p key={period} className="flex flex-wrap items-center gap-2">
            <span>
              {formatCost(spentMicroUsd)} of {formatCost(limitMicroUsd)} {BUDGETS[period]}
            </span>
            {spentMicroUsd >= limitMicroUsd && <Badge tone="warning">Used up</Badge>}
          </p>
        ))}
      </div>
      {costs?.length === 0 && (
        <p className="text-muted-foreground text-sm">No finished runs in this period.</p>
      )}
      {costs !== undefined && costs.length > 0 && <CostTable costs={costs} />}
    </section>
  );
}

function CostTable({ costs }: { costs: readonly CostView[] }) {
  const cell = "px-3 py-2 text-left whitespace-nowrap";
  const figure = cn(cell, "text-right tabular-nums");
  // On a phone there is only room for what matters most.
  const tokens = cn(figure, "hidden sm:table-cell");
  const total = costs.reduce((sum, { costMicroUsd }) => sum + costMicroUsd, 0);
  return (
    <Card className="relative overflow-x-auto">
      <table className="w-full text-sm">
        <thead className="border-b text-muted-foreground text-xs">
          <tr>
            {[
              ["Stage", cell],
              ["Model", cell],
              ["Runs", figure],
              ["Tokens in / out", tokens],
              ["Cost", figure],
            ].map(([title, className]) => (
              <th key={title} scope="col" className={cn(className, "font-medium")}>
                {title}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {costs.map(({ stage, model, runs, inputTokens, outputTokens, costMicroUsd }) => (
            <tr key={`${stage} ${model}`} className="border-b">
              <td className={cell}>{stage}</td>
              <td className={cell}>{model ?? "–"}</td>
              <td className={figure}>{runs}</td>
              <td className={tokens}>
                {formatCount(inputTokens)} / {formatCount(outputTokens)}
              </td>
              <td className={figure}>{formatCost(costMicroUsd)}</td>
            </tr>
          ))}
        </tbody>
        <tfoot>
          <tr className="font-medium">
            <th scope="row" colSpan={3} className={cn(cell, "font-medium")}>
              Total
            </th>
            <td className={tokens} />
            <td className={figure}>{formatCost(total)}</td>
          </tr>
        </tfoot>
      </table>
    </Card>
  );
}
