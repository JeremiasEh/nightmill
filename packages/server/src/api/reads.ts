import {
  describeTrigger,
  nextTime,
  type Task,
  type TicketEvent,
  type TicketState,
  type TicketStatus,
} from "@nightmill/core";
import {
  type AgentEvent,
  type AgentRuntime,
  type CheckEvent,
  parseCheckLine,
} from "@nightmill/sdk";
import type { Pool } from "pg";
import {
  type Budget,
  type BudgetPeriod,
  budgetStatus,
  periodStart,
  spentIn,
} from "../factory/budget.js";
import type { RunLogs } from "../factory/run-logs.js";
import type {
  CostView,
  LogEntry,
  ProjectView,
  RunLogView,
  TaskView,
  TicketEventView,
} from "./types.js";

/** Tool calls can contain whole files. */
const MAX_INPUT = 4000;

// Every query takes the organizations of whoever asks, and returns only what belongs to them.
// Most also take the projects they may see: null for all of them (administrators).

/** The projects someone may see, by slug; null for all of them. */
export type Visible = readonly string[] | null;

export async function readProjects(
  pool: Pool,
  orgIds: string[],
  budgetOf: (slug: string) => Budget | undefined,
  isConfigured: (slug: string) => boolean = () => true,
  visible: Visible = null,
): Promise<ProjectView[]> {
  const { rows } = await pool.query<
    Omit<ProjectView, "budgets"> & { spent: Record<BudgetPeriod, number> }
  >(
    `select p.slug, p.name,
       (select r.url from repositories r
        where r.project_id = p.id and r.factory_path is not null) as "repositoryUrl",
       (select coalesce(jsonb_object_agg(c.status, c.n), '{}') from
         (select t.status, count(*) as n from tickets t where t.project_id = p.id and t.replay is null
          group by 1) c
       ) as tickets,
       (select coalesce(sum(r.cost_microusd), 0)::float8 from runs r
        join tickets t on t.id = r.ticket_id where t.project_id = p.id) as "costMicroUsd",
       jsonb_build_object('day', ${spentIn("day", "p.id")}, 'month', ${spentIn("month", "p.id")})
         as spent,
       (select jsonb_build_object('reason', pp.reason, 'since', pp.since) from project_problems pp
        where pp.project_id = p.id and pp.last_at > now() - interval '1 hour') as problem
     from projects p where p.org_id = any($1) and ($2::text[] is null or p.slug = any($2))
     order by p.slug`,
    [orgIds, visible],
  );
  return rows.map(({ spent, problem, ...project }) => ({
    ...project,
    problem: problem
      ? { reason: problem.reason, since: new Date(problem.since).toISOString() }
      : null,
    budgets: budgetStatus(budgetOf(project.slug), spent),
    removed: !isConfigured(project.slug),
  }));
}

/** A task and the project whose `factory.yaml` defines it. */
export interface ProjectTask {
  projectId: string;
  task: Task;
}

/** As `TicketStore.startTask` decides it: a command that failed gives way. */
function isBusy(kind: Task["stage"]["kind"], last: TicketStatus | undefined): boolean {
  if (last === undefined || last === "done" || last === "cancelled") return false;
  return kind !== "command" || last !== "waiting";
}

export async function readTasks(
  pool: Pool,
  orgIds: string[],
  tasks: readonly ProjectTask[],
  visible: Visible = null,
): Promise<TaskView[]> {
  const { rows } = await pool.query<{
    id: string;
    slug: string;
    lasts: Record<string, NonNullable<TaskView["last"]>>;
    problems: Record<string, string>;
  }>(
    `select p.id, p.slug, (
       select coalesce(jsonb_object_agg(l.task, jsonb_build_object('id', l.id,
         'externalId', l.external_id, 'status', l.status, 'createdAt', l.created_at)), '{}')
       from (select distinct on (t.task) * from tickets t
             where t.project_id = p.id and t.task is not null
             order by t.task, t.created_at desc, t.id) l
     ) as lasts,
     (select coalesce(jsonb_object_agg(k.name, k.problem), '{}') from tasks k
      where k.project_id = p.id and k.problem is not null) as problems
     from projects p where p.org_id = any($1) and ($2::text[] is null or p.slug = any($2))
     order by p.slug`,
    [orgIds, visible],
  );
  const now = new Date();
  return rows.flatMap(({ id, slug, lasts, problems }) =>
    tasks
      .filter(({ projectId }) => projectId === id)
      .map(({ task: { name, description, on, stage } }) => ({
        project: slug,
        name,
        description: description ?? null,
        trigger: describeTrigger(on),
        next: on.type === "schedule" ? (nextTime(on, now)?.toISOString() ?? null) : null,
        startable:
          on.type !== "pull-request" &&
          on.type !== "alert" &&
          on.type !== "readiness" &&
          on.type !== "follow-ups",
        problem: problems[name] ?? null,
        busy: isBusy(stage.kind, lasts[name]?.status),
        last: lasts[name] ?? null,
      })),
  );
}

/** By project, stage and model; runs count in the period in which they ended. */
export async function readCosts(
  pool: Pool,
  orgIds: string[],
  period: BudgetPeriod | "all",
  visible: Visible = null,
): Promise<CostView[]> {
  const { rows } = await pool.query<CostView>(
    `select p.slug as project, r.stage, r.model, count(*)::int as runs,
       sum(r.input_tokens)::float8 as "inputTokens",
       sum(r.output_tokens)::float8 as "outputTokens",
       sum(r.cost_microusd)::float8 as "costMicroUsd"
     from runs r
     join tickets t on t.id = r.ticket_id
     join projects p on p.id = t.project_id
     -- Without a start: held or cancelled before there was anything to pay for.
     -- Commands have no model, and cost nothing.
     where p.org_id = any($1) and r.started_at is not null and r.model is not null
       and ($2::text[] is null or p.slug = any($2))
       and ${period === "all" ? "r.finished_at is not null" : `r.finished_at >= ${periodStart(period)}`}
     group by 1, 2, 3
     order by 1, "costMicroUsd" desc, 2, 3`,
    [orgIds, visible],
  );
  return rows;
}

/** What runs cost, by UTC day, project, stage and model, from `from` to `to` (both included). */
export async function readCostRows(
  pool: Pool,
  orgIds: string[],
  from: string,
  to: string,
  visible: Visible = null,
): Promise<
  {
    day: string;
    project: string;
    stage: string;
    model: string;
    runs: number;
    inputTokens: number;
    outputTokens: number;
    costMicroUsd: number;
  }[]
> {
  const { rows } = await pool.query(
    `select to_char(r.finished_at at time zone 'UTC', 'YYYY-MM-DD') as day, p.slug as project,
       r.stage, r.model, count(*)::int as runs,
       sum(r.input_tokens)::float8 as "inputTokens", sum(r.output_tokens)::float8 as "outputTokens",
       sum(r.cost_microusd)::float8 as "costMicroUsd"
     from runs r
     join tickets t on t.id = r.ticket_id
     join projects p on p.id = t.project_id
     where p.org_id = any($1) and r.started_at is not null and r.model is not null
       and r.finished_at >= ($2::date at time zone 'UTC')
       and r.finished_at < (($3::date + 1) at time zone 'UTC')
       and ($4::text[] is null or p.slug = any($4))
     group by 1, 2, 3, 4
     order by 1, 2, 3, 4`,
    [orgIds, from, to, visible],
  );
  return rows;
}

/** One CSV field: quoted where needed, and never read as a formula by a spreadsheet. */
export function csvField(value: string | number): string {
  let text = String(value);
  if (typeof value === "string" && /^[=+\-@\t\r]/.test(text)) text = `'${text}`;
  return /[",\r\n]/.test(text) ? `"${text.replaceAll('"', '""')}"` : text;
}

const TICKETS = `
  select t.id, p.slug as project, t.external_id as "externalId", t.external_url as url, t.title,
    t.status, t.current_stage as stage, s.state->>'phase' as phase,
    coalesce((s.state->>'attempt')::int, 0) as attempt, s.state->>'reason' as reason,
    s.state->'risk' as risk, s.state->>'environment' as environment,
    case when s.state->>'phase' = 'question' then s.state->'questions' end as questions,
    case when t.replay is not null then jsonb_build_object('run', t.replay->'run',
      'ticket', t.replay->'ticket', 'promptRef', t.replay->'promptRef') end as replay,
    (select coalesce(sum(r.cost_microusd), 0)::float8 from runs r where r.ticket_id = t.id)
      as "costMicroUsd",
    (select e.payload->'event'->'change' from ticket_events e
     where e.ticket_id = t.id and e.type = 'change.published' and e.payload->'event' ? 'change'
     order by e.id desc limit 1) as change,
    case when s.state->>'phase' = 'gate' then
      (select e.payload->'event'->>'summary' from ticket_events e
       where e.ticket_id = t.id and e.type = 'run.succeeded' and not e.payload ? 'ignored'
       order by e.id desc limit 1)
    end as summary,
    coalesce((select e.created_at from ticket_events e
      where e.ticket_id = t.id and not e.payload ? 'ignored' order by e.id desc limit 1),
      t.created_at) as since,
    t.created_at as "createdAt", t.updated_at as "updatedAt"
  from tickets t
  join projects p on p.id = t.project_id
  left join lateral (
    select e.payload->'state' as state from ticket_events e
    where e.ticket_id = t.id and e.payload ? 'state' order by e.id desc limit 1
  ) s on true`;

/** Where a page of tickets ended: the last one's latest change, to the millisecond, and its id. */
export interface TicketCursor {
  at: string;
  id: string;
}

/** A cursor as the API hands it out: opaque, so that what it holds may change. */
export function encodeTicketCursor({ at, id }: TicketCursor): string {
  return Buffer.from(`${at}|${id}`).toString("base64url");
}

/** The cursor `text` holds; undefined if it is not one this API gave. */
export function decodeTicketCursor(text: string): TicketCursor | undefined {
  const [at, id, ...rest] = Buffer.from(text, "base64url").toString("utf8").split("|");
  if (at === undefined || id === undefined || rest.length > 0) return undefined;
  if (Number.isNaN(Date.parse(at)) || !/^[0-9a-f-]{36}$/i.test(id)) return undefined;
  return { at, id };
}

/**
 * Tickets, latest change first, a page at a time: `after` continues where
 * an earlier page ended. Ordered by the millisecond, as JSON carries it, so
 * the cursor of a page's last ticket finds exactly those after it.
 */
export async function readTickets(
  pool: Pool,
  orgIds: string[],
  filter: {
    project?: string | undefined;
    status: readonly TicketStatus[];
    limit: number;
    after?: TicketCursor | undefined;
  },
  visible: Visible = null,
) {
  const { rows } = await pool.query(
    `${TICKETS}
     where t.org_id = any($1) and t.replay is null and t.status::text = any($2) and ($3::text is null or p.slug = $3)
       and ($5::timestamptz is null
            or (date_trunc('milliseconds', t.updated_at), t.id) < ($5::timestamptz, $6::uuid))
       and ($7::text[] is null or p.slug = any($7))
     order by date_trunc('milliseconds', t.updated_at) desc, t.id desc limit $4`,
    [
      orgIds,
      filter.status,
      filter.project ?? null,
      filter.limit + 1,
      filter.after?.at ?? null,
      filter.after?.id ?? null,
      visible,
    ],
  );
  const tickets = rows.slice(0, filter.limit);
  const more = rows.length > filter.limit;
  const last = tickets.at(-1);
  const next =
    more && last ? encodeTicketCursor({ at: last.updatedAt.toISOString(), id: last.id }) : null;
  return { tickets, more, next };
}

export async function readTicket(
  pool: Pool,
  orgIds: string[],
  id: string,
  visible: Visible = null,
) {
  const { rows } = await pool.query(
    `${TICKETS} where t.org_id = any($1) and t.id = $2 and ($3::text[] is null or p.slug = any($3))`,
    [orgIds, id, visible],
  );
  if (rows.length === 0) return undefined;
  const runs = await pool.query(
    `select id, stage, attempt, status, agent_runtime as agent, model,
       input_tokens::float8 as "inputTokens", output_tokens::float8 as "outputTokens",
       cost_microusd::float8 as "costMicroUsd", error, failover_from as "failoverFrom",
       pipeline->>'url' as "pipelineUrl",
       input is not null and status = 'succeeded' as repeatable,
       created_at as "createdAt", started_at as "startedAt", finished_at as "finishedAt"
     from runs where ticket_id = $1 order by created_at, attempt`,
    [id],
  );
  const events = await pool.query<{
    id: string;
    stage: string | null;
    actorType: string;
    actorId: string | null;
    name: string | null;
    payload: { event: TicketEvent; state: TicketState; ignored?: string };
    at: Date;
  }>(
    `select e.id, e.stage, e.actor_type as "actorType", e.actor_id as "actorId",
       u.display_name as name, e.payload, e.created_at as at
     from ticket_events e
     left join users u on e.actor_type = 'user' and u.id::text = e.actor_id
     where e.ticket_id = $1 order by e.id`,
    [id],
  );
  const history = events.rows.map(({ payload, ...row }): TicketEventView => {
    const { event, ignored } = payload;
    return {
      id: Number(row.id),
      at: row.at.toISOString(),
      actor: { type: row.actorType, name: row.name ?? row.actorId ?? row.actorType },
      stage: row.stage,
      event,
      ...(ignored === undefined ? {} : { ignored }),
    };
  });
  return { ...rows[0], runs: runs.rows, history };
}

function describe(at: string, event: AgentEvent): LogEntry[] {
  switch (event.type) {
    case "message":
      return [{ at, kind: "message", text: event.text }];
    case "log":
      return [{ at, kind: "output", stream: "stdout", text: event.text }];
    case "tool": {
      const input = JSON.stringify(event.input) ?? "";
      const cut = input.length > MAX_INPUT ? `${input.slice(0, MAX_INPUT)}…` : input;
      return [{ at, kind: "tool", name: event.name, input: cut }];
    }
    case "result":
      return [{ at, kind: "result", outcome: event.outcome, text: event.summary }];
    case "usage":
      return []; // The run has it.
  }
}

function describeCheck(at: string, event: CheckEvent): LogEntry[] {
  switch (event.type) {
    case "finding": {
      const where =
        event.path === undefined
          ? ""
          : ` (${event.path}${event.line === undefined ? "" : `:${event.line}`})`;
      const rule = event.rule === undefined ? "" : ` [${event.rule}]`;
      const detail = event.detail === undefined ? "" : `\n${event.detail}`;
      return [
        { at, kind: "message", text: `${event.severity}: ${event.title}${where}${rule}${detail}` },
      ];
    }
    case "log":
      return [{ at, kind: "output", stream: "stdout", text: event.text }];
    case "result":
      return [{ at, kind: "result", outcome: event.outcome, text: event.summary }];
  }
}

export async function readRunLog(
  { pool, logs, agent }: { pool: Pool; logs: RunLogs; agent: AgentOf },
  orgIds: string[],
  runId: string,
  after: number,
  visible: Visible = null,
): Promise<RunLogView | undefined> {
  // Before the log: if the run was over by now, the log is complete.
  const { rows } = await pool.query<{
    agent: string | null;
    model: string | null;
    location: string | null;
    ended: boolean;
  }>(
    `select r.agent_runtime as agent, r.model, r.log_uri as location,
       r.finished_at is not null as ended
     from runs r join tickets t on t.id = r.ticket_id join projects p on p.id = t.project_id
     where r.id = $1 and r.org_id = any($2) and ($3::text[] is null or p.slug = any($3))`,
    [runId, orgIds, visible],
  );
  const run = rows[0];
  if (run === undefined) return undefined;
  const { ended } = run;
  const empty = { entries: [], start: 0, next: 0, more: false, ended };
  if (run.location === null) return { ...empty, deleted: false };
  const part = await logs.readFrom(run.location, after);
  if (part === undefined) return { ...empty, deleted: true };
  const runtime = run.agent === null ? undefined : await agent(run.agent, run.model);
  const entries = part.lines.flatMap(({ time, stream, line }): LogEntry[] => {
    if (stream === "stdout" && runtime !== undefined) {
      return runtime.parseLine(line).flatMap((event) => describe(time, event));
    }
    // A run without an agent may be a check: its findings read as what it says.
    const checked = stream === "stdout" ? parseCheckLine(line) : undefined;
    if (checked !== undefined) return describeCheck(time, checked);
    return [{ at: time, kind: "output", stream, text: line }];
  });
  return { entries, start: part.start, next: part.next, more: part.more, ended, deleted: false };
}

/** The agent that made a run, if it is still configured. */
export type AgentOf = (name: string, model: string | null) => Promise<AgentRuntime | undefined>;
