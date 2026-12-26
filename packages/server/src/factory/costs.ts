import type { Pool } from "pg";

const usd = (micro: number) => `$${(micro / 1_000_000).toFixed(2)}`;

/**
 * What a ticket's runs cost since a person last stepped in (decided,
 * answered, took it over, gave it back, tried again), or since it began.
 */
export async function costSinceAPerson(pool: Pool, ticketId: string): Promise<number> {
  const { rows } = await pool.query<{ cost: number }>(
    `select coalesce(sum(r.cost_microusd), 0)::float8 as cost from runs r
     where r.ticket_id = $1 and r.created_at > coalesce(
       (select max(e.created_at) from ticket_events e
        where e.ticket_id = $1 and e.actor_type = 'user' and e.type <> 'ticket.imported'
          and not e.payload ? 'ignored'),
       '-infinity')`,
    [ticketId],
  );
  return rows[0]?.cost ?? 0;
}

/** Why a ticket may not start another run for its cost; undefined if it may. */
export function ticketLimitReason(spentMicroUsd: number, limitMicroUsd: number | null) {
  if (limitMicroUsd === null || spentMicroUsd < limitMicroUsd) return undefined;
  return (
    `this ticket has cost ${usd(spentMicroUsd)} since a person last looked at it, ` +
    `its limit is ${usd(limitMicroUsd)}: try again to let it go on, or cancel it`
  );
}

/** Tickets that went on for long enough to say what a ticket usually costs. */
const BASELINE_TICKETS = 10;
/** Days with costs, of the 28 before today, to say what a day usually costs. */
const BASELINE_DAYS = 7;
/** Below these, nothing is unusual enough to tell. */
const MIN_TICKET_MICRO_USD = 1_000_000;
const MIN_DAY_MICRO_USD = 5_000_000;

/** A ticket of the last day that cost `factor` times or more what the project's done tickets usually cost. */
export interface UnusualTicket {
  id: string;
  externalId: string;
  title: string;
  costMicroUsd: number;
  usualMicroUsd: number;
}

export async function unusualTickets(
  pool: Pool,
  projectId: string,
  factor: number,
): Promise<UnusualTicket[]> {
  const { rows } = await pool.query<UnusualTicket>(
    `with costs as (
       select t.id, t.external_id, t.title, t.status, t.updated_at,
         coalesce(sum(r.cost_microusd), 0)::float8 as cost
       from tickets t join runs r on r.ticket_id = t.id
       where t.project_id = $1 and t.replay is null and t.updated_at > now() - interval '90 days'
       group by t.id),
     usual as (
       select percentile_cont(0.5) within group (order by cost)::float8 as median, count(*) as n
       from costs where status = 'done')
     select c.id, c.external_id as "externalId", c.title, c.cost as "costMicroUsd",
       u.median as "usualMicroUsd"
     from costs c cross join usual u
     where u.n >= $3 and c.updated_at > now() - interval '1 day' and c.cost >= $4
       and c.cost >= $2 * u.median
     order by c.cost desc`,
    [projectId, factor, BASELINE_TICKETS, MIN_TICKET_MICRO_USD],
  );
  return rows;
}

/** What the project spent today (UTC), and on a usual day of the 28 before; undefined if it is not unusual. */
export async function unusualDay(
  pool: Pool,
  projectId: string,
  factor: number,
): Promise<{ costMicroUsd: number; usualMicroUsd: number } | undefined> {
  const today = "date_trunc('day', now() at time zone 'UTC') at time zone 'UTC'";
  const { rows } = await pool.query<{ today: number; usual: number | null; days: number }>(
    `with days as (
       select date_trunc('day', r.finished_at at time zone 'UTC') at time zone 'UTC' as day,
         sum(r.cost_microusd)::float8 as cost
       from runs r join tickets t on t.id = r.ticket_id
       where t.project_id = $1 and r.finished_at >= ${today} - interval '28 days'
       group by 1)
     select coalesce((select cost from days where day = ${today}), 0) as today,
       (select percentile_cont(0.5) within group (order by cost) from days where day < ${today})::float8 as usual,
       (select count(*) from days where day < ${today})::int as days`,
    [projectId],
  );
  const row = rows[0];
  if (row === undefined || row.usual === null || row.days < BASELINE_DAYS) return undefined;
  if (row.today < MIN_DAY_MICRO_USD || row.today < factor * row.usual) return undefined;
  return { costMicroUsd: row.today, usualMicroUsd: row.usual };
}
