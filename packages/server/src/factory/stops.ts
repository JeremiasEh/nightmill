import type { Pool } from "pg";

/** What an emergency stop covers: the whole instance, a project group, or one project. */
export type StopScope = "instance" | "group" | "project";

export interface Stop {
  scope: StopScope;
  /** The group's or project's name; empty for the instance. */
  name: string;
  reason: string;
  by: string;
  at: Date;
}

/**
 * Emergency stops: while one covers a project, none of its runs start, and
 * those that ran were stopped; their tickets wait, and go on once it is lifted.
 */
export class Stops {
  readonly #pool: Pool;

  constructor(pool: Pool) {
    this.#pool = pool;
  }

  async list(): Promise<Stop[]> {
    const { rows } = await this.#pool.query<Stop>(
      `select scope, name, reason, stopped_by_name as by, created_at as at from stops
       order by case scope when 'instance' then 0 when 'group' then 1 else 2 end, name`,
    );
    return rows;
  }

  /** Sets a stop, or gives one that is there a new reason. In the audit log. */
  async stop(
    scope: StopScope,
    name: string,
    reason: string,
    actor: { id?: string | undefined; name: string },
  ): Promise<void> {
    await this.#pool.query(
      `with stored as (
         insert into stops (scope, name, reason, stopped_by_id, stopped_by_name)
         values ($1, $2, $3, $4, $5)
         on conflict (scope, name) do update set reason = $3, stopped_by_id = $4,
           stopped_by_name = $5, created_at = now()
         returning scope, name
       )
       insert into audit_events (actor_id, actor_name, action, subject, details)
       select $4, $5, 'runs.stopped', case when scope = 'instance' then 'the instance' else scope || ' ' || name end,
         jsonb_build_object('reason', $3::text)
       from stored`,
      [scope, name, reason, actor.id ?? null, actor.name],
    );
  }

  /** Lifts a stop; false if there was none. In the audit log. */
  async resume(
    scope: StopScope,
    name: string,
    actor: { id?: string | undefined; name: string },
  ): Promise<boolean> {
    const { rowCount } = await this.#pool.query(
      `with lifted as (
         delete from stops where scope = $1 and name = $2 returning scope, name
       )
       insert into audit_events (actor_id, actor_name, action, subject)
       select $3, $4, 'runs.resumed', case when scope = 'instance' then 'the instance' else scope || ' ' || name end
       from lifted`,
      [scope, name, actor.id ?? null, actor.name],
    );
    return (rowCount ?? 0) > 0;
  }

  /** The stop that covers a project, the widest first; undefined if none does. */
  async covering(project: { slug: string; groups?: readonly string[] }): Promise<Stop | undefined> {
    const { rows } = await this.#pool.query<Stop>(
      `select scope, name, reason, stopped_by_name as by, created_at as at from stops
       where scope = 'instance' or (scope = 'group' and name = any($1)) or (scope = 'project' and name = $2)
       order by case scope when 'instance' then 0 when 'group' then 1 else 2 end, name limit 1`,
      [project.groups ?? [], project.slug],
    );
    return rows[0];
  }
}

/** Why a run waits, for the ticket. */
export function stopReason(stop: Stop): string {
  const what =
    stop.scope === "instance"
      ? "all runs are stopped"
      : stop.scope === "group"
        ? `the runs of the project group ${stop.name} are stopped`
        : "the project's runs are stopped";
  return `${what} by ${stop.by}: ${stop.reason}. The ticket goes on once they are resumed.`;
}
