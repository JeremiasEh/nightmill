import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { claudeCodePlugin } from "@nightmill/agent-claude-code";
import { parseFactoryYaml } from "@nightmill/core";
import { runMigrations } from "@nightmill/db";
import { createTestDatabase, databaseUrl, type TestDatabase } from "@nightmill/db/testing";
import { Engine, RunLogs } from "@nightmill/server";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { duration, runTicketCommand, runUserCommand, UsageError } from "./commands.js";

describe("duration", () => {
  it("writes how long a run took, short", () => {
    expect(duration(null)).toBe("-");
    expect(duration(0)).toBe("0s");
    expect(duration(45.9)).toBe("45s");
    expect(duration(60)).toBe("1m 00s");
    expect(duration(245)).toBe("4m 05s");
    expect(duration(3599)).toBe("59m 59s");
    expect(duration(3720)).toBe("1h 02m");
    expect(duration(30 * 3600 + 5 * 60)).toBe("30h 05m");
  });
});

const parsed = parseFactoryYaml(
  "version: 1\nmodels: { default: anthropic/claude-opus-5-5 }\nstages:\n  implement: { agent: developer }\ntasks:\n  update: { on: { schedule: '0 6 * * 1' }, agent: developer, prompt: 'repo://u.md' }\n",
);
if (!parsed.ok) throw new Error("invalid test config");
const { config } = parsed;

describe.skipIf(!databaseUrl)("ticket commands", () => {
  let db: TestDatabase;
  let engine: Engine;
  let orgId: string;
  const projects: Record<string, string> = {};
  let output = "";
  let directory: string;
  let logs: RunLogs;
  const silent = { debug() {}, info() {}, warn() {}, error() {} };

  const nightmill = (...args: string[]) =>
    runTicketCommand(args, {
      pool: db.pool,
      // The real one records the projects too, also while a command changes a ticket.
      configFor: async () => {
        await db.pool.query("update projects set updated_at = now()");
        return config;
      },
      logs,
      agent: async (name) =>
        name === "developer"
          ? claudeCodePlugin.create(
              { image: `sha256:${"a".repeat(64)}` },
              { logger: silent, secret: () => Promise.reject(new Error("unused")) },
            )
          : undefined,
      write: (text) => {
        output += text;
      },
    });

  async function ticket(externalId: string, project = "shop", title = `Title ${externalId}`) {
    const { ticketId } = await engine.store.importTicket({
      orgId,
      projectId: projects[project] as string,
      tracker: "git",
      ticket: { externalId, title, body: "", labels: [] },
    });
    return ticketId;
  }
  const run = { stage: "implement", attempt: 1 };

  async function toGate(id: string) {
    await engine.store.submit(id, { type: "run.succeeded", ...run }, { type: "agent" });
    const change = { id: "7", url: "https://example.com/pull/7", sha: "a".repeat(40) };
    await engine.store.submit(id, { type: "change.published", ...run, change }, { type: "system" });
  }

  beforeAll(async () => {
    directory = await mkdtemp(join(tmpdir(), "nightmill-cli-"));
    logs = new RunLogs({ directory, logger: silent });
    db = await createTestDatabase();
    await runMigrations(db.pool);
    const org = await db.pool.query(
      "insert into organizations (slug, name) values ('default', 'Default') returning id",
    );
    orgId = org.rows[0].id;
    for (const slug of ["shop", "blog"]) {
      const { rows } = await db.pool.query(
        "insert into projects (org_id, slug, name) values ($1, $2, $2) returning id",
        [orgId, slug],
      );
      projects[slug] = rows[0].id;
    }
    const unused = async () => {};
    engine = new Engine({
      pool: db.pool,
      configFor: async () => config,
      handlers: {
        "start-run": unused,
        "cancel-run": unused,
        publish: unused,
        report: unused,
        notify: unused,
      },
      logger: { debug() {}, info() {}, warn() {}, error() {} },
    });
    await engine.migrate();
  }, 60_000);

  beforeEach(() => {
    output = "";
  });

  afterAll(async () => {
    await db?.drop();
    await rm(directory, { recursive: true, force: true });
  });

  it("shows tickets, their runs and history, without control characters", async () => {
    const id = await ticket("a-1", "shop", "Evil \u001b[2J title");
    await toGate(id);
    await nightmill("status");
    expect(output).toMatch(/shop\s+a-1\s+waiting\s+implement\s+gate\s+\$0\.00\s+Evil/);
    expect(output).not.toContain("\u001b");
    output = "";
    await nightmill("show", "a-1");
    expect(output).toContain("change: https://example.com/pull/7");
    expect(output).toContain("change.published");
  });

  it("manages accounts for the web interface", async () => {
    await db.pool.query(
      "insert into organizations (slug, name) values ('default', 'Default') on conflict do nothing",
    );
    const user = async (...args: string[]) => {
      output = "";
      await runUserCommand(args, { pool: db.pool, write: (text) => (output += text) });
      return output;
    };
    expect(await user("list")).toBe("No accounts.\n");
    const password = /only now: (\S+)\n/;
    const first = password.exec(await user("add", "jo@example.com", "--name", "Jo"))?.[1];
    expect(first).toMatch(/^[0-9a-z-]{29}$/);
    expect(await user("list")).toMatch(/jo@example\.com\s+Jo\s+admin\s+password\s+-/);
    expect(await user("role", "jo@example.com", "viewer")).toContain("is viewer now");
    expect(await user("list")).toMatch(/Jo\s+viewer/);
    await expect(user("role", "jo@example.com", "boss")).rejects.toThrow(/viewer, reviewer, admin/);
    expect(password.exec(await user("password", "jo@example.com"))?.[1]).not.toBe(first);
    expect(await user("remove", "jo@example.com")).toContain("no access");
    expect(await user("list")).toBe("No accounts.\n");
    for (const args of [["add"], ["add", "jo"], ["remove", "jo@example.com"], ["promote", "x"]]) {
      await expect(user(...args), args.join(" ")).rejects.toThrow(UsageError);
    }
  });

  it("shows how long each run took", async () => {
    const id = await ticket("d-1");
    await db.pool.query(
      `insert into runs (org_id, ticket_id, stage, attempt, status, started_at, finished_at) values
         ($1, $2, 'implement', 1, 'succeeded', now() - interval '1 hour', now() - interval '56 minutes 55 seconds'),
         ($1, $2, 'implement', 2, 'running', now() - interval '62 minutes 30 seconds', null),
         ($1, $2, 'implement', 3, 'queued', null, null)`,
      [orgId, id],
    );
    await nightmill("show", "d-1");
    expect(output).toMatch(/STATUS\s+TIME\s+MODEL/);
    expect(output).toMatch(/implement\s+1\s+succeeded\s+3m 05s\s/);
    expect(output).toMatch(/implement\s+2\s+running\s+1h 02m\s/);
    expect(output).toMatch(/implement\s+3\s+queued\s+-\s/);
  });

  it("shows what the agent did in a run", async () => {
    const id = await ticket("l-1");
    await expect(nightmill("logs", "l-1")).rejects.toThrow(/no such run/);
    const addRun = async (attempt: number, agent: string, location: string | null) =>
      db.pool.query(
        `insert into runs (org_id, ticket_id, stage, attempt, agent_runtime, log_uri)
         values ($1, $2, 'implement', $3, $4, $5)`,
        [orgId, id, attempt, agent, location],
      );
    const log = await logs.open("run-l1");
    const say = (type: string, content: unknown[]) =>
      log.write("stdout", JSON.stringify({ type, message: { content } }));
    await say("assistant", [{ type: "text", text: "Looking\u001b[2J\naround" }]);
    await say("assistant", [{ type: "tool_use", name: "Bash", input: { command: "npm test" } }]);
    await say("user", [{ type: "tool_result", is_error: true, content: "exit code 1" }]);
    await log.write("stderr", "oops \u009b2J");
    await log.write("nightmill", "the run ended: exit code 1");
    await log.close();
    await addRun(1, "developer", log.location);

    await nightmill("logs", "l-1");
    expect(output.replace(/^\d\d:\d\d:\d\d/gm, "time")).toBe(`shop/l-1, run 1 of implement

time  Looking [2J
          around
time  [Bash] {"command":"npm test"}
time  The tool failed: exit code 1
time  stderr: oops  2J
time  nightmill: the run ended: exit code 1
`);
    output = "";
    await nightmill("logs", "l-1", "--raw");
    const raw = output.trim().split("\n");
    expect(raw).toHaveLength(5);
    expect(output).not.toContain("\u009b");
    expect(JSON.parse(raw[3] as string)).toMatchObject({ stream: "stderr", line: "oops \u009b2J" });

    await addRun(2, "gone", null);
    await addRun(3, "gone", "file:deleted.ndjson");
    await expect(nightmill("logs", "l-1")).rejects.toThrow(/run 3 of implement was deleted/);
    await expect(nightmill("logs", "l-1", "--run", "2")).rejects.toThrow(/has no log/);
    await expect(nightmill("logs", "l-1", "--run", "x")).rejects.toThrow(/needs a number/);
    await expect(nightmill("logs", "l-1", "--stage", "nope")).rejects.toThrow(/no such run/);
    output = "";
    await nightmill("logs", "l-1", "--run", "1");
    expect(output).toContain("npm test");
  });

  it("approves, requests changes with what to change, and cancels", async () => {
    const approved = await ticket("b-1");
    await toGate(approved);
    await nightmill("approve", "b-1");
    expect((await engine.store.state(approved)).phase).toBe("merge");
    // Still open until its pull request is merged.
    output = "";
    await nightmill("status");
    expect(output).toContain("b-1");
    await engine.store.submit(approved, { type: "change.merged" }, { type: "system", id: "scm" });
    output = "";
    await nightmill("status");
    expect(output).not.toContain("b-1");
    await nightmill("status", "--all");
    expect(output).toContain("b-1");

    const rejected = await ticket("b-2");
    await toGate(rejected);
    await expect(nightmill("request-changes", "b-2")).rejects.toThrow(/say what to change/);
    await nightmill("request-changes", "b-2", "Use", "204.");
    expect((await engine.store.history(rejected)).at(-1)).toMatchObject({
      actorId: "cli",
      event: { feedback: [{ author: "operator", body: "Use 204." }] },
      state: { phase: "running", attempt: 2 },
    });
    await nightmill("cancel", "b-2");
    expect((await engine.store.state(rejected)).status).toBe("cancelled");
  });

  it("shows what the agent asks, and answers it", async () => {
    const asking = await ticket("q-1");
    const questions = [{ question: "405 or 404?", options: ["405", "404"], assumption: "405" }];
    await engine.store.submit(asking, { type: "run.asked", ...run, questions }, { type: "agent" });
    output = "";
    await nightmill("show", "q-1");
    expect(output).toContain(
      "reason: the agent has questions\nquestion 1: 405 or 404?\n  - 405\n  - 404\n  without an answer: 405\n",
    );
    await expect(nightmill("answer", "q-1")).rejects.toThrow(/say what/);
    await nightmill("answer", "q-1", "405,", "with", "Allow.");
    expect((await engine.store.history(asking)).at(-1)).toMatchObject({
      event: {
        type: "questions.answered",
        answers: [{ author: "operator", body: "Answers to your questions: 405, with Allow." }],
      },
      state: { phase: "running", attempt: 2 },
    });
  });

  it("lists tasks and starts them", async () => {
    await nightmill("start", "shop/update");
    expect(output).toBe("started shop/update-1\n");
    await expect(nightmill("start", "shop/update")).rejects.toThrow(
      "shop: not started, update-1 is still open",
    );
    await expect(nightmill("start", "shop/nope")).rejects.toThrow("shop has no task nope");
    await expect(nightmill("start", "shop")).rejects.toThrow("<project>/<task>");
    output = "";
    await nightmill("tasks");
    expect(output).toMatch(
      /^shop\/update +0 6 \* \* 1 \(UTC\) +\d{4}-\d\d-\d\dT06:00:00.000Z +update-1 \(running\)$/m,
    );
  });

  it("says why nothing was done", async () => {
    await ticket("c-1");
    await expect(nightmill("retry", "c-1")).rejects.toThrow(/nothing done: .*not blocked/);
    await expect(nightmill("show", "nope")).rejects.toThrow(UsageError);
    await expect(nightmill("explode", "c-1")).rejects.toThrow(/unknown command/);
  });

  it("asks for the project when an id is ambiguous", async () => {
    await ticket("d-1", "shop");
    const blog = await ticket("d-1", "blog");
    await expect(nightmill("cancel", "d-1")).rejects.toThrow(/several tickets/);
    await nightmill("cancel", "blog/d-1");
    expect((await engine.store.state(blog)).status).toBe("cancelled");
  });
});
