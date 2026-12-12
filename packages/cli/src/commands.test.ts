import { parseFactoryYaml } from "@nightmill/core";
import { runMigrations } from "@nightmill/db";
import { createTestDatabase, databaseUrl, type TestDatabase } from "@nightmill/db/testing";
import { Engine } from "@nightmill/server";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { runTicketCommand, UsageError } from "./commands.js";

const parsed = parseFactoryYaml(
  "version: 1\nmodels: { default: anthropic/claude-opus-5-5 }\nstages:\n  implement: { agent: developer }\n",
);
if (!parsed.ok) throw new Error("invalid test config");
const { config } = parsed;

describe.skipIf(!databaseUrl)("ticket commands", () => {
  let db: TestDatabase;
  let engine: Engine;
  let orgId: string;
  const projects: Record<string, string> = {};
  let output = "";

  const nightmill = (...args: string[]) =>
    runTicketCommand(args, {
      pool: db.pool,
      configFor: async () => config,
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
      handlers: { "start-run": unused, "cancel-run": unused, publish: unused, report: unused },
      logger: { debug() {}, info() {}, warn() {}, error() {} },
    });
    await engine.migrate();
  }, 60_000);

  beforeEach(() => {
    output = "";
  });

  afterAll(async () => {
    await db?.drop();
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

  it("approves, rejects with a reason, and cancels", async () => {
    const approved = await ticket("b-1");
    await toGate(approved);
    await nightmill("approve", "b-1");
    expect((await engine.store.state(approved)).status).toBe("done");
    output = "";
    await nightmill("status");
    expect(output).not.toContain("b-1");
    await nightmill("status", "--all");
    expect(output).toContain("b-1");

    const rejected = await ticket("b-2");
    await toGate(rejected);
    await expect(nightmill("reject", "b-2")).rejects.toThrow(/say why/);
    await nightmill("reject", "b-2", "Use", "204.");
    expect((await engine.store.history(rejected)).at(-1)).toMatchObject({
      actorId: "cli",
      event: { feedback: [{ author: "operator", body: "Use 204." }] },
      state: { phase: "running", attempt: 2 },
    });
    await nightmill("cancel", "b-2");
    expect((await engine.store.state(rejected)).status).toBe("cancelled");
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
