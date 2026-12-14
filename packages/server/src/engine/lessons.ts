import type { Feedback } from "@nightmill/core";
import type { Pool, PoolClient } from "pg";

/** A reason why work was sent back. */
export interface Lesson extends Feedback {
  ticket: string;
  title: string;
  stage: string;
}

/** Older ones say little about how the project works today. */
const DAYS = 90;
/** So that the prompt stays readable; the newest count. */
export const MAX_LESSONS = 100;

/**
 * Why people and agent reviews sent work back since the task last had a
 * result, oldest first. `ticketId` is the task's ticket that is to learn from
 * them: what came after it is left to the next one. A ticket that failed or
 * was cancelled before it had a result does not count, so nothing gets lost.
 */
export async function readLessons(
  db: Pool | PoolClient,
  { projectId, task, ticketId }: { projectId: string; task: string; ticketId?: string },
): Promise<Lesson[]> {
  const { rows } = await db.query<Lesson>(
    `with until as (
       select coalesce((select created_at from tickets where id = $3), now()) as at
     ), since as (
       select greatest(
         (select at from until) - make_interval(days => $4),
         (select max(t.created_at) from tickets t
          where t.project_id = $1 and t.task = $2 and t.created_at < (select at from until)
            and t.id is distinct from $3
            and (t.status = 'done' or exists (
              select from ticket_events p where p.ticket_id = t.id and p.type = 'change.published'
            )))
       ) as at
     )
     select t.external_id as ticket, t.title, e.stage, f.value->>'author' as author,
       f.value->>'body' as body, f.value->>'path' as path, (f.value->>'line')::int as line
     from ticket_events e
     join tickets t on t.id = e.ticket_id
     cross join lateral jsonb_array_elements(
       case e.type when 'gate.decided' then e.payload->'event'->'feedback'
         else e.payload->'event'->'review'->'feedback' end
     ) with ordinality f
     where t.project_id = $1 and t.replay is null and t.task is distinct from $2
       and not e.payload ? 'ignored'
       and e.created_at >= (select at from since) and e.created_at < (select at from until)
       and (
         (e.type = 'gate.decided' and e.payload->'event'->>'decision' = 'rejected')
         or (e.type = 'run.succeeded' and e.payload->'event'->'review'->>'approved' = 'false')
       )
       and trim(f.value->>'body') <> ''
     order by e.id desc, f.ordinality desc
     limit $5`,
    [projectId, task, ticketId ?? null, DAYS, MAX_LESSONS],
  );
  return rows.reverse();
}
