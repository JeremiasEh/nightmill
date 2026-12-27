import type { Pool } from "pg";

/** How a set of projects delivered in one week (UTC, from Monday). */
export interface DeliveryWeek {
  /** The Monday it begins, `YYYY-MM-DD`. */
  week: string;
  /** Tickets whose change was merged that week: the accepted work. */
  merged: number;
  /** From the ticket to its merge, in hours, of those merged that week; null without any. */
  leadTimeHours: { median: number | null; p85: number | null };
  /** Of those merged: without any person's decision, answer or hand on the way. */
  autonomous: number;
  /** Of those merged: a person did more than approve (sent it back, answered, took it over, retried). */
  interventions: number;
  /** Of those merged: sent back at least once at a gate. */
  rework: number;
  /**
   * Of those merged: failed after the merge, reverted or reported by a person
   * (change failures; dismissed ones do not count).
   */
  failures: number;
  /** What all runs of the tickets merged that week cost, in micro-USD. */
  costMicroUsd: number;
  /** Tickets opened that week from production alerts: errors that reached production. */
  alerts: number;
}

/**
 * The delivery of the projects of the organizations given, of the slugs given
 * (null: all of them), week by week over the last `weeks` weeks, this one last.
 * Replays of earlier runs do not count.
 */
export async function readDelivery(
  pool: Pool,
  orgIds: string[],
  slugs: readonly string[] | null,
  weeks: number,
): Promise<DeliveryWeek[]> {
  const { rows } = await pool.query<{
    week: string;
    merged: number;
    median: number | null;
    p85: number | null;
    autonomous: number;
    interventions: number;
    rework: number;
    failures: number;
    cost: number;
    alerts: number;
  }>(
    `with weeks as (
       select generate_series(
         date_trunc('week', now() at time zone 'UTC') - ($3::int - 1) * interval '1 week',
         date_trunc('week', now() at time zone 'UTC'), interval '1 week') as week),
     scope as (
       select p.id from projects p
       where p.org_id = any($1) and ($2::text[] is null or p.slug = any($2))),
     merges as (
       select distinct on (t.id) t.id, t.created_at, e.created_at as merged_at
       from ticket_events e join tickets t on t.id = e.ticket_id
       where t.project_id in (select id from scope) and t.replay is null
         and e.type = 'change.merged' and not e.payload ? 'ignored'
         and e.created_at >= (select min(week) from weeks) at time zone 'UTC'
       order by t.id, e.created_at),
     people as (
       select h.ticket_id, h.type, h.payload->'event'->>'decision' as decision from ticket_events h
       where h.ticket_id in (select id from merges) and h.actor_type = 'user'
         and h.type <> 'ticket.imported' and not h.payload ? 'ignored'),
     merged as (
       select m.id, date_trunc('week', m.merged_at at time zone 'UTC') as week,
         extract(epoch from m.merged_at - m.created_at) / 3600 as hours,
         not exists (select 1 from people h where h.ticket_id = m.id) as autonomous,
         exists (select 1 from people h where h.ticket_id = m.id
           and not (h.type = 'gate.decided' and h.decision = 'approved')) as intervened,
         exists (select 1 from people h where h.ticket_id = m.id
           and h.type = 'gate.decided' and h.decision = 'rejected') as reworked,
         exists (select 1 from change_failures f
           where f.ticket_id = m.id and f.dismissed_at is null) as failed,
         (select coalesce(sum(r.cost_microusd), 0) from runs r where r.ticket_id = m.id) as cost
       from merges m),
     alerts as (
       select date_trunc('week', t.created_at at time zone 'UTC') as week, count(*) as count
       from tickets t
       where t.project_id in (select id from scope) and t.cause->>'key' like 'alert:%'
         and t.created_at >= (select min(week) from weeks) at time zone 'UTC'
       group by 1)
     select to_char(w.week, 'YYYY-MM-DD') as week,
       count(m.id)::int as merged,
       percentile_cont(0.5) within group (order by m.hours)::float8 as median,
       percentile_cont(0.85) within group (order by m.hours)::float8 as p85,
       (count(m.id) filter (where m.autonomous))::int as autonomous,
       (count(m.id) filter (where m.intervened))::int as interventions,
       (count(m.id) filter (where m.reworked))::int as rework,
       (count(m.id) filter (where m.failed))::int as failures,
       coalesce(sum(m.cost), 0)::float8 as cost,
       coalesce(max(a.count), 0)::int as alerts
     from weeks w
     left join merged m on m.week = w.week
     left join alerts a on a.week = w.week
     group by w.week order by w.week`,
    [orgIds, slugs, weeks],
  );
  return rows.map((row) => ({
    week: row.week,
    merged: row.merged,
    leadTimeHours: { median: row.median, p85: row.p85 },
    autonomous: row.autonomous,
    interventions: row.interventions,
    rework: row.rework,
    failures: row.failures,
    costMicroUsd: row.cost,
    alerts: row.alerts,
  }));
}
