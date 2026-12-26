import type {
  Command,
  FactoryConfig,
  OrchestratorOptions,
  TicketEvent,
  Transition,
} from "@nightmill/core";
import type { Logger } from "@nightmill/sdk";
import {
  Logger as GraphileLogger,
  type JobHelpers,
  makeWorkerUtils,
  type Runner,
  run,
  runMigrations,
  type TaskList,
} from "graphile-worker";
import type { Pool } from "pg";
import {
  type Actor,
  COMMAND_TASKS,
  type CommandJob,
  type TicketRef,
  TicketStore,
} from "./store.js";

export interface CommandContext extends TicketRef {
  /** Which try of this command, from 1. */
  attempt: number;
  /** Reports what happened, such as a finished run. */
  submit(event: TicketEvent, actor: Actor): Promise<Transition>;
  logger: Logger;
}

/** Carries out the orchestrator's commands: starting runs, publishing, reporting. */
export type CommandHandlers = {
  [K in Command["type"]]: (
    command: Extract<Command, { type: K }>,
    context: CommandContext,
  ) => Promise<void>;
};

export interface EngineOptions {
  pool: Pool;
  configFor: (projectId: string) => Promise<FactoryConfig>;
  handlers: CommandHandlers;
  logger: Logger;
  orchestrator?: OrchestratorOptions;
  /** Runs at the same time, at most: the runner service's `maxConcurrentRuns`. Default 4. */
  runSlots?: number;
  /** Commands carried out at the same time, runs included. Default: `runSlots` and 4 more. */
  concurrency?: number;
  pollIntervalMs?: number;
  /** For tests. */
  maxAttempts?: Partial<Record<Command["type"], number>>;
  /** Whose runs a free runner takes first. Default: all `normal`. */
  priorityFor?: (projectId: string) => Promise<"high" | "normal" | "low">;
  /**
   * Work done every minute, such as importing tickets and reading reviews.
   * Never twice at the same time; a missed minute is not made up.
   */
  everyMinute?: () => Promise<void>;
  /** The same for one project, soon after a webhook said that something changed there. */
  pollProject?: (projectId: string) => Promise<void>;
}

const PERIODIC_TASK = "nightmill_every_minute";
const POLL_PROJECT_TASK = "nightmill_poll_project";
/** Deliveries that come together, such as a review and its comments, make one round. */
const POLL_DELAY_MS = 3000;

const SYSTEM: Actor = { type: "system", id: "engine" };

/**
 * The control plane's engine: the ticket store, and a Postgres job queue
 * (Graphile Worker) that carries out the commands. Jobs are queued in the
 * same transaction as the event that caused them, and survive restarts.
 */
export class Engine {
  readonly store: TicketStore;
  readonly #options: EngineOptions;
  #runner: Runner | undefined;

  constructor(options: EngineOptions) {
    this.#options = options;
    this.store = new TicketStore({
      pool: options.pool,
      configFor: options.configFor,
      ...(options.orchestrator ? { orchestrator: options.orchestrator } : {}),
      runSlots: options.runSlots ?? 4,
      ...(options.maxAttempts ? { maxAttempts: options.maxAttempts } : {}),
      ...(options.priorityFor ? { priorityFor: options.priorityFor } : {}),
    });
  }

  /** Creates the queue's tables; safe to call on every start. */
  async migrate(): Promise<void> {
    await runMigrations({ pgPool: this.#options.pool, logger: this.#graphileLogger() });
  }

  /**
   * Starts working off the queue. With `recover`, jobs that a crashed
   * process had taken are released first, so they run again right away.
   * Only with a single control plane: another live instance's jobs would
   * be taken from it.
   */
  async start(options: { recover: boolean }): Promise<void> {
    await this.migrate();
    if (options.recover) await this.#recover();
    this.#runner = await run({
      pgPool: this.#options.pool,
      taskList: this.#taskList(),
      concurrency: this.#options.concurrency ?? (this.#options.runSlots ?? 4) + 4,
      pollInterval: this.#options.pollIntervalMs ?? 2000,
      noHandleSignals: true,
      logger: this.#graphileLogger(),
      ...(this.#options.everyMinute
        ? {
            crontab: `* * * * * ${PERIODIC_TASK} ?max=1&jobKey=${PERIODIC_TASK}&jobKeyMode=preserve_run_at`,
          }
        : {}),
    });
  }

  /**
   * Looks at a project shortly, once for all requests until then. A request
   * while it is being looked at makes another round after it.
   */
  async pollSoon(projectId: string): Promise<void> {
    await this.#options.pool.query(
      `select graphile_worker.add_job($1, $2::json, job_key => $3, max_attempts => 1,
         run_at => now() + $4 * interval '1 millisecond', job_key_mode => 'preserve_run_at')`,
      [POLL_PROJECT_TASK, JSON.stringify({ projectId }), `poll:${projectId}`, POLL_DELAY_MS],
    );
  }

  async stop(): Promise<void> {
    await this.#runner?.stop();
    this.#runner = undefined;
  }

  async #recover(): Promise<void> {
    const { pool } = this.#options;
    const { rows } = await pool.query<{ id: string; attempts: number; locked_by: string }>(
      "select id, attempts, locked_by from graphile_worker.jobs where locked_by is not null",
    );
    if (rows.length === 0) return;
    const utils = await makeWorkerUtils({
      pgPool: this.#options.pool,
      logger: this.#graphileLogger(),
    });
    try {
      await utils.forceUnlockWorkers([...new Set(rows.map((row) => row.locked_by))]);
      // The interrupted try does not count: otherwise a few restarts during one
      // long run use up its tries, and the job never runs again.
      for (const row of rows) {
        await utils.rescheduleJobs([row.id], {
          runAt: new Date(),
          attempts: Math.max(0, row.attempts - 1),
        });
      }
    } finally {
      await utils.release();
    }
    this.#options.logger.warn("released jobs of a stopped process", { jobs: rows.length });
  }

  #taskList(): TaskList {
    const list: TaskList = {};
    for (const [type, { task }] of Object.entries(COMMAND_TASKS)) {
      list[task] = (payload, helpers) => this.#carryOut(type as Command["type"], payload, helpers);
    }
    const everyMinute = this.#options.everyMinute;
    if (everyMinute) {
      let busy = false;
      list[PERIODIC_TASK] = async () => {
        if (busy) return;
        busy = true;
        try {
          await everyMinute();
        } catch (error) {
          // The next minute tries again; retrying now would pile up.
          this.#options.logger.error("periodic work failed", {
            reason: error instanceof Error ? error.message : String(error),
          });
        } finally {
          busy = false;
        }
      };
    }
    const pollProject = this.#options.pollProject;
    if (pollProject) {
      list[POLL_PROJECT_TASK] = async (payload) => {
        const { projectId } = payload as { projectId: string };
        try {
          await pollProject(projectId);
        } catch (error) {
          // The round every minute, or the next webhook, looks again.
          this.#options.logger.error("looking at a project failed", {
            projectId,
            reason: error instanceof Error ? error.message : String(error),
          });
        }
      };
    }
    return list;
  }

  async #carryOut(type: Command["type"], payload: unknown, helpers: JobHelpers): Promise<void> {
    const job = payload as CommandJob;
    if (job?.command?.type !== type) throw new Error(`malformed ${type} job`);
    const { logger } = this.#options;
    const context: CommandContext = {
      ticketId: job.ticketId,
      orgId: job.orgId,
      projectId: job.projectId,
      attempt: helpers.job.attempts,
      submit: (event, actor) => this.store.submit(job.ticketId, event, actor),
      logger,
    };
    const handler = this.#options.handlers[type] as (
      command: Command,
      context: CommandContext,
    ) => Promise<void>;
    try {
      if (job.command.type === "report") {
        // A report that is tried again may be out of date; a newer one has its own job.
        const state = await this.store.state(job.ticketId);
        const { status, stage } = job.command;
        if (status !== state.status || (stage !== undefined && stage !== state.stage)) return;
      }
      await handler(job.command, context);
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      if (helpers.job.attempts < helpers.job.max_attempts) {
        logger.warn("command failed; it will be tried again", {
          ticketId: job.ticketId,
          type,
          reason,
        });
        throw error;
      }
      logger.error("command failed for good", { ticketId: job.ticketId, type, reason });
      await this.#gaveUp(job, reason);
    }
  }

  /** Turns a command that failed for good into an event, so the ticket does not hang. */
  async #gaveUp(job: CommandJob, reason: string): Promise<void> {
    const { command } = job;
    if (command.type === "start-run") {
      const { stage, attempt } = command;
      await this.store.submit(
        job.ticketId,
        { type: "run.failed", stage, attempt, reason: `could not run: ${reason}` },
        SYSTEM,
      );
    } else if (command.type === "publish") {
      const { stage, attempt } = command;
      await this.store.submit(
        job.ticketId,
        { type: "change.publish_failed", stage, attempt, reason },
        SYSTEM,
      );
    }
  }

  #graphileLogger(): GraphileLogger {
    const logger = this.#options.logger;
    return new GraphileLogger(() => (level, message, meta) => {
      const fields = { component: "queue", ...(meta ?? {}) };
      if (level === "error") logger.error(message, fields);
      else if (level === "warning") logger.warn(message, fields);
      else logger.debug(message, fields);
    });
  }
}
