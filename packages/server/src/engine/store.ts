import {
  type ActorType,
  type Cause,
  type Command,
  chooseFlow,
  DEFAULT_OPTIONS,
  decide,
  type FactoryConfig,
  type FlowGraph,
  flowOf,
  INITIAL_STATE,
  type OrchestratorOptions,
  type Replay,
  type Task,
  type TicketEvent,
  type TicketState,
  type Transition,
  ticketPipeline,
} from "@nightmill/core";
import type { TrackedTicket } from "@nightmill/sdk";
import type { Pool, PoolClient } from "pg";
import { readLessons } from "./lessons.js";

export interface Actor {
  type: ActorType;
  /** User id, run id or component name. */
  id?: string;
}

/** Where a ticket lives; carried by every job. */
export interface TicketRef {
  ticketId: string;
  orgId: string;
  projectId: string;
}

/** The job queue's task for each command, and how often it is tried. */
export const COMMAND_TASKS: Record<Command["type"], { task: string; maxAttempts: number }> = {
  "start-run": { task: "nightmill_start_run", maxAttempts: 3 },
  "cancel-run": { task: "nightmill_cancel_run", maxAttempts: 5 },
  publish: { task: "nightmill_publish", maxAttempts: 5 },
  report: { task: "nightmill_report", maxAttempts: 5 },
  notify: { task: "nightmill_notify", maxAttempts: 3 },
};

const REPORT_QUEUES = 4;
/** In place of a tracker's name for the tickets that tasks make. */
export const TASKS = "tasks";
/** The same for tickets that repeat a run. */
export const REPLAYS = "replays";
/** Later than anything that somebody waits for. */
const REPLAY_PRIORITY = 10;
/** Of the job queue, where the lower number goes first; replays come after `normal`. */
const PRIORITIES = { high: -20, normal: 0, low: 20 } as const;
type RunPriority = keyof typeof PRIORITIES;
/** The most a project's runs already at work push its next one back. */
const BUSY_LIMIT = 5;

/** The task's new ticket, or why there is none. */
export type StartedTask =
  | { started: true; ticketId: string; externalId: string }
  | { started: false; reason: string; externalId?: string };

export interface CommandJob extends TicketRef {
  command: Command;
}

/** One job per command; a newer report replaces one not yet sent. */
function jobKey(ticketId: string, command: Command): string {
  if (command.type === "report") return `${ticketId}:report`;
  if (command.type === "notify") return `${ticketId}:notify:${command.stage}`;
  return `${ticketId}:${command.type}:${command.stage}:${command.attempt}`;
}

export interface StoredEvent {
  id: number;
  type: string;
  stage: string | null;
  actorType: ActorType;
  actorId: string | null;
  event: TicketEvent;
  state: TicketState;
  ignored?: string;
  createdAt: Date;
}

/**
 * Tickets and their history in Postgres. An event, the ticket's new status
 * and the jobs for its commands are written in one transaction: after a
 * crash, either all of it happened or none of it.
 */
export class TicketStore {
  readonly #pool: Pool;
  readonly #configFor: (projectId: string) => Promise<FactoryConfig>;
  readonly #options: OrchestratorOptions;
  readonly #priorityFor: ((projectId: string) => Promise<RunPriority>) | undefined;
  readonly #maxAttempts: Partial<Record<Command["type"], number>>;
  readonly #runSlots: number;

  constructor(options: {
    pool: Pool;
    /** The project's validated `factory.yaml`. */
    configFor: (projectId: string) => Promise<FactoryConfig>;
    orchestrator?: OrchestratorOptions;
    /** Runs at the same time, at most. Default 4, like the runner service. */
    runSlots?: number;
    /** For tests: how often a command's job is tried. */
    maxAttempts?: Partial<Record<Command["type"], number>>;
    /** Whose runs a free runner takes first. Default: all `normal`. */
    priorityFor?: (projectId: string) => Promise<RunPriority>;
  }) {
    this.#priorityFor = options.priorityFor;
    this.#pool = options.pool;
    this.#configFor = options.configFor;
    this.#options = options.orchestrator ?? DEFAULT_OPTIONS;
    this.#maxAttempts = options.maxAttempts ?? {};
    this.#runSlots = options.runSlots ?? 4;
  }

  /**
   * A queue does one job at a time. Runs are spread over as many queues as may
   * run at once, so runs that have to wait hold up neither the runner nor the
   * other commands. A ticket's runs of different stages, such as those side by
   * side in a group, go to different queues, so that they run at once. Reports
   * are spread over a few so that those of one ticket never overtake each other.
   */
  #queue(ticketId: string, command: Command): string | null {
    const { type } = command;
    const slot = (slots: number) => Number.parseInt(ticketId.slice(-8), 16) % slots;
    if (type === "start-run") {
      const spread = [...command.stage].reduce((sum, char) => sum + char.charCodeAt(0), 0);
      return `nightmill_runs_${(slot(this.#runSlots) + spread) % this.#runSlots}`;
    }
    if (type === "report") return `nightmill_reports_${slot(REPORT_QUEUES)}`;
    return null;
  }

  async #transaction<T>(work: (client: PoolClient) => Promise<T>): Promise<T> {
    const client = await this.#pool.connect();
    try {
      await client.query("begin");
      const result = await work(client);
      await client.query("commit");
      return result;
    } catch (error) {
      await client.query("rollback").catch(() => {});
      throw error;
    } finally {
      client.release();
    }
  }

  /**
   * Mirrors a tracker ticket into a project. A new ticket starts its
   * pipeline; a known one only gets its title and link updated.
   */
  async importTicket(input: {
    orgId: string;
    projectId: string;
    tracker: string;
    ticket: TrackedTicket;
  }): Promise<{ ticketId: string; created: boolean }> {
    const { rows } = await this.#pool.query<{ id: string; created: boolean; started: boolean }>(
      `insert into tickets (org_id, project_id, tracker, external_id, external_url, title, labels)
       values ($1, $2, $3, $4, $5, $6, $7)
       on conflict (project_id, tracker, external_id)
       do update set title = excluded.title, external_url = excluded.external_url,
         labels = excluded.labels,
         -- Trackers report every ticket again and again.
         updated_at = case
           when (tickets.title, tickets.external_url) is distinct from
             (excluded.title, excluded.external_url) then now()
           else tickets.updated_at end
       returning id, (xmax = 0) as created,
         exists (select 1 from ticket_events e where e.ticket_id = tickets.id) as started`,
      [
        input.orgId,
        input.projectId,
        input.tracker,
        input.ticket.externalId,
        input.ticket.url ?? null,
        input.ticket.title,
        // Some of them can make the ticket's gates stricter: `risk.labels`.
        input.ticket.labels.slice(0, 50).map((label) => label.slice(0, 100)),
      ],
    );
    const row = rows[0] as { id: string; created: boolean; started: boolean };
    // Not `created`: an earlier import may have stopped before its event.
    if (!row.started) {
      const labels = input.ticket.labels.slice(0, 50).map((label) => label.slice(0, 100));
      // The project's rules give it its flow by its labels, once: it keeps it.
      const flow = chooseFlow(await this.#configFor(input.projectId), labels);
      if (flow !== undefined) {
        await this.#pool.query("update tickets set flow = $2 where id = $1 and flow is null", [
          row.id,
          flow,
        ]);
      }
      await this.submit(
        row.id,
        { type: "ticket.imported", labels },
        { type: "system", id: "tracker" },
      );
    }
    return { ticketId: row.id, created: row.created };
  }

  /**
   * Makes a ticket for a task and starts it. Not if there is one already: an
   * open one of the same group, or any for the same event. Then that is the
   * answer, and nothing happens. But a command's result is only worth something
   * until the next one: an open ticket gives way if it failed, or is about
   * something older.
   */
  async startTask(
    input: { orgId: string; projectId: string; task: Task; cause?: Cause },
    actor: Actor,
  ): Promise<StartedTask> {
    const { orgId, projectId, task, cause } = input;
    return this.#transaction(async (client) => {
      // One at a time, so that two cannot start the same task. Not a lock on the project's row:
      // reading the configuration may write to it, on another connection, and would wait for us.
      await client.query("select pg_advisory_xact_lock(hashtextextended($1, 0))", [
        `nightmill:task:${projectId}:${task.name}`,
      ]);
      const { rows } = await client.query<{
        id: string;
        externalId: string;
        open: boolean;
        waiting: boolean;
        key: string | null;
        group: string;
      }>(
        `select id, external_id as "externalId", status not in ('done', 'cancelled') as open,
           status = 'waiting' as waiting, cause->>'key' as key, coalesce(cause->>'group', '') as group
         from tickets where project_id = $1 and task = $2 order by created_at, id`,
        [projectId, task.name],
      );
      const found = ({ externalId, open }: { externalId: string; open: boolean }) =>
        ({
          started: false,
          externalId,
          reason: `${externalId} ${open ? "is still open" : "was already about this"}`,
        }) as const;
      const same = cause && rows.find(({ key }) => key === cause.key);
      if (same !== undefined) return found(same);
      for (const ticket of rows) {
        if (!ticket.open || ticket.group !== (cause?.group ?? "")) continue;
        const outdated = task.stage.kind === "command" && (ticket.waiting || cause !== undefined);
        if (!outdated) return found(ticket);
        await this.#apply(client, ticket.id, { type: "ticket.cancelled" }, actor);
      }
      if (task.learn && (await readLessons(client, { projectId, task: task.name })).length === 0) {
        return { started: false, reason: "no work was sent back since the last time" };
      }
      // Tickets are never deleted, so the number is free.
      const externalId = `${task.name}-${rows.length + 1}`;
      const label = cause?.label ?? new Date().toISOString().slice(0, 10);
      const ticket = await client.query<{ id: string }>(
        `insert into tickets (org_id, project_id, tracker, external_id, title, task, cause)
         values ($1, $2, $3, $4, $5, $6, $7) returning id`,
        [
          orgId,
          projectId,
          TASKS,
          externalId,
          `${task.description ?? task.name} (${label})`,
          task.name,
          cause === undefined ? null : JSON.stringify(cause),
        ],
      );
      const ticketId = (ticket.rows[0] as { id: string }).id;
      await this.#apply(client, ticketId, { type: "ticket.imported" }, actor);
      return { ticketId, externalId, started: true };
    });
  }

  /** Makes a ticket for each replay and starts them: all or none. */
  async startReplays(
    input: { orgId: string; projectId: string; replays: { title: string; replay: Replay }[] },
    actor: Actor,
  ): Promise<string[]> {
    const { orgId, projectId, replays } = input;
    return this.#transaction(async (client) => {
      await client.query("select pg_advisory_xact_lock(hashtextextended($1, 0))", [
        `nightmill:replays:${projectId}`,
      ]);
      const { rows } = await client.query<{ n: number }>(
        "select count(*)::int as n from tickets where project_id = $1 and tracker = $2",
        [projectId, REPLAYS],
      );
      let number = rows[0]?.n ?? 0;
      const ids: string[] = [];
      for (const { title, replay } of replays) {
        const ticket = await client.query<{ id: string }>(
          `insert into tickets (org_id, project_id, tracker, external_id, title, replay)
           values ($1, $2, $3, $4, $5, $6) returning id`,
          [orgId, projectId, REPLAYS, `replay-${++number}`, title, JSON.stringify(replay)],
        );
        const { id } = ticket.rows[0] as { id: string };
        await this.#apply(client, id, { type: "ticket.imported" }, actor);
        ids.push(id);
      }
      return ids;
    });
  }

  /** Records an event, applies the orchestrator's rules and queues the commands. */
  async submit(
    ticketId: string,
    event: TicketEvent,
    actor: Actor,
    /** Sees the state the event would apply to; nothing can change it meanwhile. Throws to refuse. */
    check?: (state: TicketState, config: FactoryConfig) => void,
  ): Promise<Transition> {
    return this.#transaction((client) => this.#apply(client, ticketId, event, actor, check));
  }

  async #apply(
    client: PoolClient,
    ticketId: string,
    event: TicketEvent,
    actor: Actor,
    check?: (state: TicketState, config: FactoryConfig) => void,
  ): Promise<Transition> {
    const ticket = await client.query<{
      org_id: string;
      project_id: string;
      task: string | null;
      replay: Replay | null;
      flow: string | null;
    }>("select org_id, project_id, task, replay, flow from tickets where id = $1 for update", [
      ticketId,
    ]);
    const row = ticket.rows[0];
    if (row === undefined) throw new Error(`unknown ticket ${ticketId}`);
    const ref: TicketRef = { ticketId, orgId: row.org_id, projectId: row.project_id };

    const state = await this.#currentState(client, ticketId);
    const pipeline = ticketPipeline(await this.#configFor(ref.projectId), row);
    const kept = await this.#keptFlow(client, ticketId);
    const config = kept === undefined ? pipeline : { ...pipeline, flow: kept };
    check?.(state, config);
    const transition = decide(config, state, event, this.#options);
    // The ticket starts: from now on it keeps the flow it started with.
    if (
      kept === undefined &&
      event.type === "ticket.imported" &&
      transition.ignored === undefined
    ) {
      await client.query(
        `insert into ticket_flows (ticket_id, org_id, flow) values ($1, $2, $3)
           on conflict (ticket_id) do nothing`,
        [ticketId, ref.orgId, JSON.stringify(flowOf(config))],
      );
    }

    await client.query(
      `insert into ticket_events (org_id, ticket_id, type, stage, actor_type, actor_id, payload)
         values ($1, $2, $3, $4, $5, $6, $7)`,
      [
        ref.orgId,
        ticketId,
        event.type,
        ("stage" in event ? event.stage : state.stage) ?? null,
        actor.type,
        actor.id ?? null,
        JSON.stringify({
          event,
          state: transition.state,
          ...(transition.ignored ? { ignored: transition.ignored } : {}),
        }),
      ],
    );
    if (transition.ignored === undefined) {
      await client.query(
        "update tickets set status = $2, current_stage = $3, updated_at = now() where id = $1",
        [ticketId, transition.state.status, transition.state.stage ?? null],
      );
    }
    for (const command of transition.commands) {
      const { task, maxAttempts } = COMMAND_TASKS[command.type];
      const job: CommandJob = { ...ref, command };
      const priority =
        command.type === "start-run"
          ? (row.replay ? REPLAY_PRIORITY : 0) + (await this.#runPriority(client, ref, ticketId))
          : 0;
      await this.#addJob(client, [
        task,
        JSON.stringify(job),
        jobKey(ticketId, command),
        this.#maxAttempts[command.type] ?? maxAttempts,
        this.#queue(ticketId, command),
        priority,
      ]);
    }
    return transition;
  }

  /**
   * Where a run goes among those that wait for a runner: by its project's
   * priority, then behind those of projects with fewer runs at work, so that
   * one project's many tickets do not keep the others waiting.
   */
  async #runPriority(client: PoolClient, ref: TicketRef, ticketId: string): Promise<number> {
    const level = (await this.#priorityFor?.(ref.projectId).catch(() => undefined)) ?? "normal";
    const { rows } = await client.query<{ busy: number }>(
      `select count(*)::int as busy from tickets
       where project_id = $1 and status = 'running' and id <> $2`,
      [ref.projectId, ticketId],
    );
    return PRIORITIES[level] + Math.min(rows[0]?.busy ?? 0, BUSY_LIMIT);
  }

  /**
   * Queues a job in place of one with the same key. If a worker takes the old
   * one at that very moment, add_job adds nothing and only returns null. By
   * then the old job is visibly taken, so the next try adds the new one.
   */
  async #addJob(client: PoolClient, values: unknown[]): Promise<void> {
    for (let attempt = 0; attempt < 5; attempt++) {
      const { rows } = await client.query<{ id: string | null }>(
        "select id from graphile_worker.add_job($1, $2::json, job_key => $3, max_attempts => $4, queue_name => $5, priority => $6)",
        values,
      );
      if (rows[0]?.id != null) return;
    }
    throw new Error(`could not queue ${values[0]}`);
  }

  /** The state after the ticket's last event, as recorded with it. */
  async #currentState(client: Pool | PoolClient, ticketId: string): Promise<TicketState> {
    const { rows } = await client.query<{ state: TicketState }>(
      `select payload->'state' as state from ticket_events
       where ticket_id = $1 and payload ? 'state'
       order by id desc limit 1`,
      [ticketId],
    );
    return rows[0]?.state ?? INITIAL_STATE;
  }

  /** Its stages, in the order of the flow it keeps; those its project no longer has are left out. */
  async pipeline(ticketId: string): Promise<FactoryConfig["stages"]> {
    const config = await this.config(ticketId);
    return flowOf(config).stages.flatMap((name) => {
      const stage = config.stages.find((candidate) => candidate.name === name);
      return stage === undefined ? [] : [stage];
    });
  }

  /** Its project's configuration as it counts for the ticket: for a task or a repeated run, only its stages. */
  async config(ticketId: string): Promise<FactoryConfig> {
    const { rows } = await this.#pool.query<{
      project_id: string;
      task: string | null;
      replay: Replay | null;
      flow: string | null;
    }>("select project_id, task, replay, flow from tickets where id = $1", [ticketId]);
    const row = rows[0];
    if (row === undefined) throw new Error(`unknown ticket ${ticketId}`);
    // The flow its rules gave it; one its project no longer names leaves it with the default
    // stages, where the flow it keeps finds what is gone.
    const pipeline = ticketPipeline(await this.#configFor(row.project_id), row);
    const kept = await this.#keptFlow(this.#pool, ticketId);
    return kept === undefined ? pipeline : { ...pipeline, flow: kept };
  }

  /**
   * The flow the ticket keeps from its start, if it has one: tickets that
   * started before nightmill kept flows follow their project's stages as they are.
   */
  async #keptFlow(db: Pool | PoolClient, ticketId: string): Promise<FlowGraph | undefined> {
    const { rows } = await db.query<{ flow: FlowGraph }>(
      "select flow from ticket_flows where ticket_id = $1",
      [ticketId],
    );
    return rows[0]?.flow;
  }

  async state(ticketId: string): Promise<TicketState> {
    return this.#currentState(this.#pool, ticketId);
  }

  /** The ticket's history, oldest first. */
  async history(ticketId: string): Promise<StoredEvent[]> {
    const { rows } = await this.#pool.query(
      `select id, type, stage, actor_type, actor_id, payload, created_at from ticket_events
       where ticket_id = $1 order by id`,
      [ticketId],
    );
    return rows.map((row) => ({
      id: Number(row.id),
      type: row.type,
      stage: row.stage,
      actorType: row.actor_type,
      actorId: row.actor_id,
      event: row.payload.event,
      state: row.payload.state,
      ...(row.payload.ignored ? { ignored: row.payload.ignored } : {}),
      createdAt: row.created_at,
    }));
  }
}
