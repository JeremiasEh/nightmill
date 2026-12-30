import type { DeliveryView, DeliveryWeek } from "@nightmill/server/api";
import { useQuery } from "@tanstack/react-query";
import { getRouteApi } from "@tanstack/react-router";
import { Message } from "../components/message.js";
import { PageHeader } from "../components/page-header.js";
import { Card } from "../components/ui/card.js";
import { DELIVERY_WEEKS, type DeliveryWeeks, deliveryQuery } from "../lib/api.js";
import { formatCost } from "../lib/format.js";
import { cn } from "../lib/utils.js";

const route = getRouteApi("/delivery");

type Scope = DeliveryView["scopes"][number];
const scopeKey = (scope: Scope) => `${scope.kind}:${scope.name}`;
const scopeLabel = (scope: Scope) =>
  scope.kind === "all"
    ? "All projects"
    : scope.kind === "group"
      ? `Group ${scope.name}`
      : scope.name;

/** Hours as a person reads them: under two days in hours, else in days. */
export function formatHours(hours: number | null): string {
  if (hours === null) return "–";
  if (hours < 1) return `${Math.max(1, Math.round(hours * 60))} min`;
  if (hours < 48) return `${Math.round(hours)} h`;
  return `${(hours / 24).toFixed(1)} d`;
}

const share = (part: number, whole: number) =>
  whole === 0 ? "–" : `${Math.round((part / whole) * 100)}%`;

/**
 * How the projects deliver, week by week: what was accepted, how long it took,
 * how much people had to step in, what it cost, and what broke in production.
 */
export function DeliveryPage() {
  const { scope: chosen, weeks = 12 } = route.useSearch();
  const navigate = route.useNavigate();
  const delivery = useQuery(deliveryQuery(weeks));
  const scopes = delivery.data?.scopes ?? [];
  const scope = scopes.find((each) => scopeKey(each) === chosen) ?? scopes[0];

  return (
    <>
      <PageHeader
        title="Delivery"
        description="How fast tickets get done, how often without a person, and how often a change failed afterwards."
        docs="web.md#delivery"
        actions={
          <>
            <label className="flex items-center gap-2 text-sm">
              Of
              <select
                value={scope ? scopeKey(scope) : ""}
                onChange={({ target }) =>
                  navigate({ search: (search) => ({ ...search, scope: target.value }) })
                }
                className="h-9 rounded-md border bg-card px-2"
              >
                {scopes.map((each) => (
                  <option key={scopeKey(each)} value={scopeKey(each)}>
                    {scopeLabel(each)}
                  </option>
                ))}
              </select>
            </label>
            <label className="flex items-center gap-2 text-sm">
              Over
              <select
                value={weeks}
                onChange={({ target }) =>
                  navigate({
                    search: (search) => ({
                      ...search,
                      weeks: Number(target.value) as DeliveryWeeks,
                    }),
                  })
                }
                className="h-9 rounded-md border bg-card px-2"
              >
                {DELIVERY_WEEKS.map((value) => (
                  <option key={value} value={value}>
                    {value} weeks
                  </option>
                ))}
              </select>
            </label>
          </>
        }
      />
      <details className="mb-6 max-w-4xl text-muted-foreground text-sm">
        <summary className="cursor-pointer hover:text-foreground">What the numbers mean</summary>
        <p className="mt-2">
          Tickets count when their change is merged. Lead time runs from the ticket to the merge.
          Autonomous: no person had to decide, answer or step in. Interventions: a person did more
          than approve (sent it back, answered the agent, took it over or tried again). Rework: sent
          back at least once. Change failures: merged changes that were reverted afterwards, or that
          someone reported as failed, counted in the week they were merged. Production alerts are
          tickets opened from alerts. Weeks begin on Monday, in UTC.
        </p>
      </details>
      {delivery.error && <Message error>Cannot load it: {delivery.error.message}</Message>}
      {!delivery.data && !delivery.error && <Message>Loading…</Message>}
      {scope && <Summary weeks={scope.weeks} />}
      {scope && <WeekTable weeks={scope.weeks} />}
    </>
  );
}

function Summary({ weeks }: { weeks: DeliveryWeek[] }) {
  const sum = (pick: (week: DeliveryWeek) => number) =>
    weeks.reduce((total, week) => total + pick(week), 0);
  const merged = sum((week) => week.merged);
  const figures = [
    ["Accepted tickets", String(merged)],
    [
      "Autonomous",
      share(
        sum((week) => week.autonomous),
        merged,
      ),
    ],
    [
      "With interventions",
      share(
        sum((week) => week.interventions),
        merged,
      ),
    ],
    [
      "Reworked",
      share(
        sum((week) => week.rework),
        merged,
      ),
    ],
    [
      "Change failure rate",
      share(
        sum((week) => week.failures),
        merged,
      ),
    ],
    [
      "Cost per accepted ticket",
      merged === 0 ? "–" : formatCost(sum((week) => week.costMicroUsd) / merged),
    ],
    [
      "Production alerts per accepted ticket",
      merged === 0 ? "–" : (sum((week) => week.alerts) / merged).toFixed(2),
    ],
  ] as const;
  return (
    <dl className="mb-6 grid max-w-4xl grid-cols-2 gap-3 sm:grid-cols-3">
      {figures.map(([label, value]) => (
        <Card key={label} className="p-3">
          <dt className="text-muted-foreground text-xs">{label}</dt>
          <dd className="font-semibold text-lg tabular-nums">{value}</dd>
        </Card>
      ))}
    </dl>
  );
}

function WeekTable({ weeks }: { weeks: DeliveryWeek[] }) {
  const cell = "px-3 py-2 text-right tabular-nums";
  return (
    <Card className="max-w-5xl overflow-x-auto">
      <table className="w-full text-sm">
        <thead className="text-muted-foreground text-xs">
          <tr className="border-b">
            <th className="px-3 py-2 text-left font-medium">Week of</th>
            <th className={cn(cell, "font-medium")}>Accepted</th>
            <th className={cn(cell, "font-medium")}>Lead time (median / 85%)</th>
            <th className={cn(cell, "font-medium")}>Autonomous</th>
            <th className={cn(cell, "font-medium")}>Interventions</th>
            <th className={cn(cell, "font-medium")}>Rework</th>
            <th className={cn(cell, "font-medium")}>Change failures</th>
            <th className={cn(cell, "font-medium")}>Cost per ticket</th>
            <th className={cn(cell, "font-medium")}>Production alerts</th>
          </tr>
        </thead>
        <tbody>
          {[...weeks].reverse().map((week) => (
            <tr key={week.week} className="border-b last:border-0">
              <td className="px-3 py-2">{week.week}</td>
              <td className={cell}>{week.merged}</td>
              <td className={cell}>
                {formatHours(week.leadTimeHours.median)} / {formatHours(week.leadTimeHours.p85)}
              </td>
              <td className={cell}>{share(week.autonomous, week.merged)}</td>
              <td className={cell}>{share(week.interventions, week.merged)}</td>
              <td className={cell}>{share(week.rework, week.merged)}</td>
              <td className={cell}>{share(week.failures, week.merged)}</td>
              <td className={cell}>
                {week.merged === 0 ? "–" : formatCost(week.costMicroUsd / week.merged)}
              </td>
              <td className={cell}>{week.alerts}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </Card>
  );
}
