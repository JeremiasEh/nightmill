import {
  type FactoryConfig,
  type FactoryDefaults,
  parseFactoryYaml,
  replay,
  type TicketEvent,
} from "@nightmill/core";
import { runMigrations } from "@nightmill/db";
import { createTestDatabase, databaseUrl, type TestDatabase } from "@nightmill/db/testing";
import type { Logger } from "@nightmill/sdk";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { type CommandHandlers, Engine } from "./engine.js";

function factory(yaml: string, defaults?: FactoryDefaults): FactoryConfig {
  const result = parseFactoryYaml(
    `version: 1\nmodels: { default: anthropic/claude-opus-5-5 }\n${yaml}`,
    defaults,
  );
  if (!result.ok) throw new Error(JSON.stringify(result.errors));
  return result.config;
}

const phase1 = factory("stages:\n  implement: { agent: developer, gate: review }\n");

const silent: Logger = { debug() {}, info() {}, warn() {}, error() {} };

async function until<T>(
  read: () => Promise<T>,
  done: (value: T) => boolean,
  ms = 15_000,
): Promise<T> {
  const started = Date.now();
  for (;;) {
    const value = await read();
    if (done(value)) return value;
    if (Date.now() - started > ms)
      throw new Error(`timed out; last value: ${JSON.stringify(value)}`);
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

describe.skipIf(!databaseUrl)("Engine", () => {
  let db: TestDatabase;
  let orgId: string;
  let projectId: string;
  let engine: Engine | undefined;
  let counter = 0;
  const reports: { ticketId: string; status: string }[] = [];

  /** Handlers that act like a run that succeeds and a publication that works. */
  function happyHandlers(overrides: Partial<CommandHandlers> = {}): CommandHandlers {
    return {
      "start-run": async (command, context) => {
        await context.submit(
          { type: "run.succeeded", stage: command.stage, attempt: command.attempt },
          { type: "agent" },
        );
      },
      "cancel-run": async () => {},
      publish: async (command, context) => {
        await context.submit(
          { type: "change.published", stage: command.stage, attempt: command.attempt },
          { type: "system", id: "scm" },
        );
      },
      report: async (command, context) => {
        reports.push({ ticketId: context.ticketId, status: command.status });
      },
      notify: async () => {},
      ...overrides,
    };
  }

  function newEngine(handlers: CommandHandlers, config = phase1, leaseSeconds?: number) {
    return new Engine({
      pool: db.pool,
      configFor: async () => config,
      handlers,
      logger: silent,
      pollIntervalMs: 100,
      maxAttempts: { "start-run": 2, publish: 1 },
      ...(leaseSeconds === undefined ? {} : { leaseSeconds }),
    });
  }

  async function importTicket(e: Engine) {
    const externalId = `T-${++counter}`;
    return e.store.importTicket({
      orgId,
      projectId,
      tracker: "git",
      ticket: { externalId, title: `Ticket ${externalId}`, body: "", labels: [] },
    });
  }

  beforeAll(async () => {
    db = await createTestDatabase();
    await runMigrations(db.pool);
    const org = await db.pool.query<{ id: string }>(
      "insert into organizations (slug, name) values ('acme', 'Acme') returning id",
    );
    orgId = org.rows[0]?.id as string;
    const project = await db.pool.query<{ id: string }>(
      "insert into projects (org_id, slug, name) values ($1, 'shop', 'Shop') returning id",
      [orgId],
    );
    projectId = project.rows[0]?.id as string;
  }, 60_000);

  afterEach(async () => {
    await engine?.stop();
    engine = undefined;
  });

  afterAll(async () => {
    await db?.drop();
  });

  beforeEach(() => {
    reports.length = 0;
  });

  it("reports a ticket's status in order, even when the tracker is slow", async () => {
    let reporting = 0;
    engine = newEngine(
      happyHandlers({
        report: async (command, context) => {
          reporting++;
          if (command.status === "waiting") await new Promise((r) => setTimeout(r, 1000));
          reports.push({ ticketId: context.ticketId, status: command.status });
          reporting--;
        },
      }),
    );
    await engine.start({ recover: false });
    const { ticketId } = await importTicket(engine);
    await until(
      () => engine?.store.state(ticketId) as Promise<{ phase?: string }>,
      (state) => state.phase === "gate",
    );
    await until(
      async () => reporting,
      (n) => n > 0,
    );
    await engine.store.submit(
      ticketId,
      { type: "gate.decided", stage: "implement", decision: "approved", feedback: [] },
      { type: "user", id: "alice" },
    );
    await engine.store.submit(ticketId, { type: "change.merged" }, { type: "system", id: "scm" });
    await until(
      async () => reports.some((report) => report.status === "done") && reporting === 0,
      (finished) => finished,
    );
    expect(reports.at(-1)?.status).toBe("done");
  });

  it("keeps the time of a ticket's last change when the tracker reports it again", async () => {
    const idle = newEngine(happyHandlers());
    await idle.migrate();
    const ticket = { externalId: "T-again", title: "Same", body: "", labels: [] };
    const updatedAt = async (title = ticket.title) => {
      const input = { orgId, projectId, tracker: "git", ticket: { ...ticket, title } };
      const { ticketId } = await idle.store.importTicket(input);
      const sql = "select updated_at from tickets where id = $1";
      return (await db.pool.query<{ updated_at: Date }>(sql, [ticketId])).rows[0]?.updated_at;
    };
    const first = await updatedAt();
    expect(await updatedAt()).toEqual(first);
    expect(await updatedAt("New title")).not.toEqual(first);
  });

  it("queues runs by their project's priority, behind those of less busy projects", async () => {
    await db.pool.query("delete from graphile_worker._private_jobs");
    await db.pool.query("update tickets set status = 'done' where project_id = $1", [projectId]);
    let level: "high" | "normal" | "low" = "low";
    // Not started: only what it queues counts.
    const idle = new Engine({
      pool: db.pool,
      configFor: async () => phase1,
      handlers: happyHandlers(),
      logger: silent,
      priorityFor: async () => level,
    });
    await idle.migrate();
    const priority = async (ticketId: string) =>
      (
        await db.pool.query<{ priority: number }>(
          `select priority from graphile_worker._private_jobs
           where payload->>'ticketId' = $1 and payload->'command'->>'type' = 'start-run'`,
          [ticketId],
        )
      ).rows[0]?.priority;
    const first = await importTicket(idle);
    expect(await priority(first.ticketId)).toBe(20);
    level = "high";
    // One ticket of the project is at work already: one further back.
    const second = await importTicket(idle);
    expect(await priority(second.ticketId)).toBe(-19);
    await db.pool.query("delete from graphile_worker._private_jobs");
  });

  it("loses no job when a worker takes the one it replaces at the same moment", async () => {
    // Not started: the test plays the worker.
    const idle = newEngine(happyHandlers());
    await idle.migrate();
    const { ticketId } = await importTicket(idle);
    const worker = await db.pool.connect();
    try {
      await worker.query("begin");
      const taken = await worker.query(
        "update graphile_worker._private_jobs set locked_at = now(), locked_by = 'test' where key = $1",
        [`${ticketId}:report`],
      );
      expect(taken.rowCount).toBe(1);
      const submitted = idle.store.submit(ticketId, { type: "ticket.cancelled" }, { type: "user" });
      // The new report now waits for the worker's transaction.
      await until(
        async () =>
          (
            await db.pool.query(
              "select 1 from pg_stat_activity where datname = current_database() and wait_event_type = 'Lock'",
            )
          ).rowCount,
        (waiting) => waiting === 1,
      );
      await worker.query("commit");
      await submitted;
    } finally {
      worker.release();
    }
    const { rows } = await db.pool.query(
      "select payload->'command'->>'status' as status from graphile_worker._private_jobs where key = $1",
      [`${ticketId}:report`],
    );
    expect(rows).toEqual([{ status: "cancelled" }]);
    await db.pool.query("delete from graphile_worker._private_jobs");
  });

  it("takes a ticket to its review gate, and to done once approved and merged", async () => {
    engine = newEngine(happyHandlers());
    await engine.start({ recover: false });
    const { ticketId, created } = await importTicket(engine);
    expect(created).toBe(true);

    const waiting = await until(
      () => engine?.store.state(ticketId) as Promise<{ phase?: string }>,
      (state) => state.phase === "gate",
    );
    expect(waiting).toMatchObject({ status: "waiting", stage: "implement" });
    const row = await db.pool.query("select status, current_stage from tickets where id = $1", [
      ticketId,
    ]);
    expect(row.rows[0]).toEqual({ status: "waiting", current_stage: "implement" });

    await engine.store.submit(
      ticketId,
      { type: "gate.decided", stage: "implement", decision: "approved", feedback: [] },
      { type: "user", id: "alice" },
    );
    const history = await engine.store.history(ticketId);
    expect(history.map((event) => event.type)).toEqual([
      "ticket.imported",
      "run.succeeded",
      "change.published",
      "gate.decided",
    ]);
    // Approved, it waits for a person to merge its pull request.
    expect(history.at(-1)?.state).toMatchObject({ status: "waiting", phase: "merge" });
    expect(history.map((event) => event.actorType)).toEqual(["system", "agent", "system", "user"]);
    // The recorded history replays to the same state.
    expect(
      replay(
        phase1,
        history.map((event) => event.event),
      ),
    ).toEqual(history.at(-1)?.state);
    // Once it is merged, it is done.
    await engine.store.submit(ticketId, { type: "change.merged" }, { type: "system", id: "scm" });
    await until(
      async () => reports.filter((report) => report.ticketId === ticketId).at(-1)?.status,
      (status) => status === "done",
    );
  });

  it("gives a ticket the flow its labels choose, and it keeps it", async () => {
    const flows = {
      bugfix: {
        versions: [{ version: 1, stages: { fix: { agent: "developer", gate: "review" } } }],
      },
    };
    const config = factory(
      `stages:
  implement: { agent: developer, gate: review }
flows:
  rules:
    - { when: { labels: [bug] }, flow: org://bugfix }
`,
      { flows },
    );
    engine = new Engine({
      pool: db.pool,
      configFor: async () => config,
      handlers: happyHandlers(),
      logger: silent,
      pollIntervalMs: 100,
    });
    await engine.start({ recover: false });
    const bug = await engine.store.importTicket({
      orgId,
      projectId,
      tracker: "git",
      ticket: { externalId: `T-${++counter}`, title: "Crash", body: "", labels: ["Bug"] },
    });
    const other = await importTicket(engine);
    await until(
      () => engine?.store.state(bug.ticketId) as Promise<{ phase?: string; stage?: string }>,
      (state) => state.phase === "gate" && state.stage === "fix",
    );
    const chosen = await db.pool.query("select flow from tickets where id = $1", [bug.ticketId]);
    expect(chosen.rows[0]?.flow).toBe("org://bugfix@1");
    expect((await engine.store.pipeline(bug.ticketId)).map(({ name }) => name)).toEqual(["fix"]);
    expect((await engine.store.pipeline(other.ticketId)).map(({ name }) => name)).toEqual([
      "implement",
    ]);
  });

  it("keeps the flow a ticket started with when the project's stages change", async () => {
    const before = factory(`stages:
  implement: { agent: developer, gate: review }
  docs: { agent: writer, gate: review }
`);
    // Since then, docs come first, and a review stage was added at the end.
    const after = factory(`stages:
  docs: { agent: writer, gate: review }
  implement: { agent: developer, gate: review }
  review: { agent: reviewer, verifies: true }
`);
    let config = before;
    engine = new Engine({
      pool: db.pool,
      configFor: async () => config,
      handlers: happyHandlers(),
      logger: silent,
      pollIntervalMs: 100,
    });
    await engine.start({ recover: false });
    const { ticketId } = await importTicket(engine);
    await until(
      () => engine?.store.state(ticketId) as Promise<{ phase?: string; stage?: string }>,
      (state) => state.phase === "gate" && state.stage === "implement",
    );
    const kept = await db.pool.query("select flow from ticket_flows where ticket_id = $1", [
      ticketId,
    ]);
    expect(kept.rows[0]?.flow.stages).toEqual(["implement", "docs"]);

    config = after;
    // Its steps and its way on stay those it started with.
    expect((await engine.store.pipeline(ticketId)).map(({ name }) => name)).toEqual([
      "implement",
      "docs",
    ]);
    await engine.store.submit(
      ticketId,
      { type: "gate.decided", stage: "implement", decision: "approved", feedback: [] },
      { type: "user", id: "alice" },
    );
    const docs = await until(
      () => engine?.store.state(ticketId) as Promise<{ phase?: string; stage?: string }>,
      (state) => state.phase === "gate" && state.stage === "docs",
    );
    expect(docs).toMatchObject({ status: "waiting" });
    await engine.store.submit(
      ticketId,
      { type: "gate.decided", stage: "docs", decision: "approved", feedback: [] },
      { type: "user", id: "alice" },
    );
    // No review stage: the flow it kept ends after docs.
    expect(await engine.store.state(ticketId)).toMatchObject({ phase: "merge", stage: "docs" });
    // Its flow is part of its record.
    await expect(
      db.pool.query("delete from ticket_flows where ticket_id = $1", [ticketId]),
    ).rejects.toThrow(/append-only/);

    // A ticket that starts now gets the new flow.
    const { ticketId: later } = await importTicket(engine);
    await until(
      () => engine?.store.state(later) as Promise<{ stage?: string }>,
      (state) => state.stage === "docs",
    );
    expect((await engine.store.pipeline(later)).map(({ name }) => name)).toEqual([
      "docs",
      "implement",
      "review",
    ]);
  });

  it("imports a ticket once; later imports only update it", async () => {
    engine = newEngine(happyHandlers());
    const first = await importTicket(engine);
    const again = await engine.store.importTicket({
      orgId,
      projectId,
      tracker: "git",
      ticket: { externalId: `T-${counter}`, title: "Renamed", body: "", labels: [] },
    });
    expect(again).toEqual({ ticketId: first.ticketId, created: false });
    expect((await engine.store.history(first.ticketId)).map((event) => event.type)).toEqual([
      "ticket.imported",
    ]);
  });

  it("reworks with the review comments, through the queue", async () => {
    // Jobs of other tests' tickets may run here too: keep this ticket's only.
    const feedback = new Map<string, unknown[]>();
    engine = newEngine(
      happyHandlers({
        "start-run": async (command, context) => {
          feedback.set(context.ticketId, [
            ...(feedback.get(context.ticketId) ?? []),
            command.feedback,
          ]);
          await context.submit(
            { type: "run.succeeded", stage: command.stage, attempt: command.attempt },
            { type: "agent" },
          );
        },
      }),
    );
    await engine.start({ recover: false });
    const { ticketId } = await importTicket(engine);
    await until(
      () => engine?.store.state(ticketId) as Promise<{ phase?: string }>,
      (s) => s.phase === "gate",
    );
    const comments = [{ author: "alice", body: "Use 204.", path: "src/a.ts", line: 3 }];
    await engine.store.submit(
      ticketId,
      { type: "gate.decided", stage: "implement", decision: "rejected", feedback: comments },
      { type: "user", id: "alice" },
    );
    const state = await until(
      () => engine?.store.state(ticketId) as Promise<{ phase?: string; rework: number }>,
      (s) => s.phase === "gate" && s.rework === 1,
    );
    expect(state.rework).toBe(1);
    expect(feedback.get(ticketId)).toEqual([[], comments]);
  });

  it("turns a command that keeps failing into an event, so the ticket does not hang", async () => {
    engine = newEngine(
      happyHandlers({
        "start-run": async () => {
          throw new Error("runner unreachable");
        },
      }),
    );
    await engine.start({ recover: false });
    const { ticketId } = await importTicket(engine);
    // Two tries of the job per run; the orchestrator runs the stage twice. Backoff makes this slow.
    const state = await until(
      () => engine?.store.state(ticketId) as Promise<{ phase?: string; reason?: string }>,
      (s) => s.phase === "running" || s.phase === "blocked",
      20_000,
    );
    expect(["running", "blocked"]).toContain(state.phase);
    const failed = await until(
      () => engine?.store.history(ticketId) as Promise<{ type: string; event: TicketEvent }[]>,
      (events) => events.some((event) => event.type === "run.failed"),
      30_000,
    );
    const event = failed.find((e) => e.type === "run.failed")?.event;
    expect(event).toMatchObject({ reason: "could not run: runner unreachable" });
  }, 60_000);

  it("runs jobs that a crashed process had taken, once its lease is over", async () => {
    const started: string[] = [];
    const handlers = happyHandlers({
      "start-run": async (_command, context) => {
        started.push(context.ticketId);
      },
    });
    engine = newEngine(handlers);
    await engine.migrate();
    const { ticketId } = await importTicket(engine);
    // A process took the job for its last try and died.
    await db.pool.query(
      `update graphile_worker._private_jobs
         set locked_at = now() - interval '1 hour', locked_by = 'dead-worker',
             attempts = max_attempts where key = $1`,
      [`${ticketId}:start-run:implement:1`],
    );
    await engine.start({ recover: false });
    await new Promise((resolve) => setTimeout(resolve, 500));
    expect(started).not.toContain(ticketId);
    await engine.stop();

    engine = newEngine(handlers);
    await engine.start({ recover: true });
    await until(
      async () => started,
      (list) => list.includes(ticketId),
    );
  });

  it("leaves the jobs of a live worker on another server alone, and takes those of a quiet one", async () => {
    const started: string[] = [];
    const handlers = happyHandlers({
      "start-run": async (_command, context) => {
        started.push(context.ticketId);
      },
    });
    engine = newEngine(handlers);
    await engine.migrate();
    const live = await importTicket(engine);
    const quiet = await importTicket(engine);
    // Both jobs were taken long ago, by workers of another server.
    for (const [ticket, worker] of [
      [live.ticketId, "other-live"],
      [quiet.ticketId, "other-quiet"],
    ] as const) {
      await db.pool.query(
        `update graphile_worker._private_jobs
           set locked_at = now() - interval '1 hour', locked_by = $2 where key = $1`,
        [`${ticket}:start-run:implement:1`, worker],
      );
    }
    await db.pool.query(
      `insert into server_workers (worker_id, instance, heartbeat_at) values
         ('other-live', 'b', now()), ('other-quiet', 'b', now() - interval '5 minutes')
       on conflict (worker_id) do update set heartbeat_at = excluded.heartbeat_at`,
    );
    engine = newEngine(handlers);
    await engine.start({ recover: true });
    await until(
      async () => started,
      (list) => list.includes(quiet.ticketId),
    );
    expect(started).not.toContain(live.ticketId);
    const { rows } = await db.pool.query<{ locked_by: string }>(
      "select locked_by from graphile_worker._private_jobs where key = $1",
      [`${live.ticketId}:start-run:implement:1`],
    );
    expect(rows[0]?.locked_by).toBe("other-live");
    // It keeps its own workers alive, under the host's name.
    const mine = await db.pool.query<{ n: number }>(
      "select count(*)::int as n from server_workers where worker_id not like 'other-%'",
    );
    expect(mine.rows[0]?.n).toBeGreaterThan(0);
    await db.pool.query("delete from server_workers where worker_id like 'other-%'");
  });

  it("leaves a job that takes longer than the lease to the worker doing it", async () => {
    // Such as building a project's sandbox image, which takes minutes.
    const started: string[] = [];
    const handlers = happyHandlers({
      "start-run": async (_command, context) => {
        started.push(context.ticketId);
        await new Promise((resolve) => setTimeout(resolve, 4000));
      },
    });
    engine = newEngine(handlers, phase1, 1);
    await engine.start({ recover: true });
    const { ticketId } = await importTicket(engine);
    await until(
      async () => started,
      (list) => list.includes(ticketId),
    );
    // Lease and checks, several times over.
    await new Promise((resolve) => setTimeout(resolve, 3500));
    expect(started.filter((id) => id === ticketId)).toHaveLength(1);
  });

  it("gives what it held to others at once after stopping on purpose", async () => {
    engine = newEngine(happyHandlers({}));
    await engine.start({ recover: true });
    await until(
      async () =>
        (
          await db.pool.query<{ n: number }>(
            "select count(*)::int as n from server_workers where heartbeat_at > now() - interval '1 minute'",
          )
        ).rows[0]?.n ?? 0,
      (n) => n > 0,
    );
    await engine.stop();
    const { rows } = await db.pool.query<{ n: number }>(
      "select count(*)::int as n from server_workers where heartbeat_at > now() - interval '1 minute'",
    );
    expect(rows[0]?.n).toBe(0);
  });

  it("starts at most `runSlots` runs at once, without holding up other commands", async () => {
    let active = 0;
    let most = 0;
    const mine = new Set<string>();
    engine = new Engine({
      pool: db.pool,
      configFor: async () => phase1,
      handlers: happyHandlers({
        "start-run": async (command, context) => {
          active++;
          most = Math.max(most, active);
          await new Promise((resolve) => setTimeout(resolve, 100));
          active--;
          await context.submit(
            { type: "run.succeeded", stage: command.stage, attempt: command.attempt },
            { type: "agent" },
          );
        },
      }),
      logger: silent,
      pollIntervalMs: 50,
      runSlots: 2,
    });
    await engine.migrate();
    for (let i = 0; i < 8; i++) mine.add((await importTicket(engine)).ticketId);
    await engine.start({ recover: false });
    const e = engine;
    await until(
      async () => Promise.all([...mine].map(async (id) => (await e.store.state(id)).phase)),
      (phases) => phases.every((phase) => phase === "gate"),
    );
    expect(most).toBeLessThanOrEqual(2);
  });

  it("starts the pipeline of a ticket whose import stopped half way", async () => {
    engine = newEngine(happyHandlers());
    await engine.migrate();
    const externalId = `T-${++counter}`;
    await db.pool.query(
      "insert into tickets (org_id, project_id, tracker, external_id, title) values ($1, $2, 'git', $3, 'Half')",
      [orgId, projectId, externalId],
    );
    const { ticketId } = await engine.store.importTicket({
      orgId,
      projectId,
      tracker: "git",
      ticket: { externalId, title: "Half", body: "", labels: [] },
    });
    expect((await engine.store.state(ticketId)).phase).toBe("running");
  });

  it("does the periodic work every minute", async () => {
    let calls = 0;
    engine = new Engine({
      pool: db.pool,
      configFor: async () => phase1,
      handlers: happyHandlers(),
      logger: silent,
      pollIntervalMs: 100,
      everyMinute: async () => {
        calls++;
      },
    });
    await engine.start({ recover: false });
    await until(
      async () => calls,
      (n) => n > 0,
      65_000,
    );
  }, 70_000);

  it("looks at a project soon after it is asked, once for requests that come together", async () => {
    const looked: string[] = [];
    engine = new Engine({
      pool: db.pool,
      configFor: async () => phase1,
      handlers: happyHandlers(),
      logger: silent,
      pollIntervalMs: 100,
      pollProject: async (projectId) => {
        looked.push(projectId);
      },
    });
    await engine.start({ recover: false });
    await engine.pollSoon("p1");
    await engine.pollSoon("p1");
    await engine.pollSoon("p2");
    await until(
      async () => looked.length,
      (n) => n >= 2,
      10_000,
    );
    await new Promise((resolve) => setTimeout(resolve, 500));
    expect(looked.sort()).toEqual(["p1", "p2"]);
  });

  it("writes nothing when an event cannot be stored completely", async () => {
    engine = newEngine(happyHandlers(), phase1);
    const { ticketId } = await importTicket(engine);
    const broken = new Engine({
      pool: db.pool,
      configFor: async () => {
        throw new Error("factory.yaml unreadable");
      },
      handlers: happyHandlers(),
      logger: silent,
    });
    await expect(
      broken.store.submit(ticketId, { type: "ticket.cancelled" }, { type: "user", id: "bob" }),
    ).rejects.toThrow(/unreadable/);
    expect((await engine.store.history(ticketId)).map((event) => event.type)).toEqual([
      "ticket.imported",
    ]);
  });

  it("records events that do not apply, without changing anything", async () => {
    engine = newEngine(happyHandlers());
    const { ticketId } = await importTicket(engine);
    const transition = await engine.store.submit(
      ticketId,
      { type: "run.succeeded", stage: "implement", attempt: 7 },
      { type: "agent" },
    );
    expect(transition.ignored).toBe("not the current run");
    const history = await engine.store.history(ticketId);
    expect(history.at(-1)).toMatchObject({ type: "run.succeeded", ignored: "not the current run" });
    expect(history.at(-1)?.state).toEqual(history.at(-2)?.state);
  });
});
