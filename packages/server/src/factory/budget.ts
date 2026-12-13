import type { Pool } from "pg";

export const BUDGET_PERIODS = ["day", "month"] as const;
export type BudgetPeriod = (typeof BUDGET_PERIODS)[number];

/** What a project may spend on models per calendar day and month, in UTC. */
export interface Budget {
  dayUsd?: number | undefined;
  monthUsd?: number | undefined;
}

export interface BudgetStatus {
  period: BudgetPeriod;
  limitMicroUsd: number;
  spentMicroUsd: number;
}

/** SQL: when the current period began. Not a place for input: `period` is one of a fixed set. */
export const periodStart = (period: BudgetPeriod) => `date_trunc('${period}', now(), 'UTC')`;

/** SQL: what the runs of `project` that ended in the current period have cost, in micro-USD. */
export const spentIn = (period: BudgetPeriod, project: string) =>
  `(select coalesce(sum(r.cost_microusd), 0)::float8 from runs r
    join tickets t on t.id = r.ticket_id
    where t.project_id = ${project} and r.finished_at >= ${periodStart(period)})`;

/** Each limit of a budget and how much of it is used. */
export function budgetStatus(
  budget: Budget | undefined,
  spent: Record<BudgetPeriod, number>,
): BudgetStatus[] {
  const limits = { day: budget?.dayUsd, month: budget?.monthUsd };
  return BUDGET_PERIODS.flatMap((period) => {
    const usd = limits[period];
    if (usd === undefined) return [];
    return [{ period, limitMicroUsd: Math.round(usd * 1_000_000), spentMicroUsd: spent[period] }];
  });
}

/** Why a project may not start a run now; undefined if it may. */
export async function budgetUsedUp(
  pool: Pool,
  projectId: string,
  budget: Budget | undefined,
): Promise<string | undefined> {
  if (budget === undefined) return undefined;
  const { rows } = await pool.query<Record<BudgetPeriod, number>>(
    `select ${spentIn("day", "$1")} as day, ${spentIn("month", "$1")} as month`,
    [projectId],
  );
  const used = budgetStatus(budget, rows[0] as Record<BudgetPeriod, number>).filter(
    ({ limitMicroUsd, spentMicroUsd }) => spentMicroUsd >= limitMicroUsd,
  );
  // The longest one: until it is over, the others do not matter.
  const last = used.at(-1);
  if (last === undefined) return undefined;
  const usd = (microUsd: number) => `$${(microUsd / 1_000_000).toFixed(2)}`;
  return (
    `the project's budget for ${last.period === "day" ? "today" : "this month"} is used up: ` +
    `${usd(last.spentMicroUsd)} of ${usd(last.limitMicroUsd)}. ` +
    `nightmill goes on by itself when the next ${last.period} begins (UTC) or the limit is raised.`
  );
}
