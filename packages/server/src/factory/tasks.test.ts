import { type Cause, type FactoryConfig, parseFactoryYaml, type Task } from "@nightmill/core";
import { runMigrations } from "@nightmill/db";
import { createTestDatabase, databaseUrl, type TestDatabase } from "@nightmill/db/testing";
import type { ChangeRequest, CheckResults } from "@nightmill/sdk";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { Project } from "./projects.js";
import { TaskWatcher } from "./tasks.js";

/** `tasks` maps names to what they are `on`. Those called `test` run a command. */
function configWith(tasks: Record<string, string>): FactoryConfig {
  const lines = Object.entries(tasks).map(([name, on]) => {
    const what = name === "test" ? "command: x" : 'agent: developer, prompt: "repo://x.md"';
    return `  ${name}: { on: ${on}, ${what} }\n`;
  });
  const result = parseFactoryYaml(
    `version: 1\nmodels: { default: a/b }\nstages: { build: { agent: developer } }\ntasks:\n${lines.join("") || "  {}"}`,
  );
  if (!result.ok) throw new Error(JSON.stringify(result.errors));
  return result.config;
}

describe.skipIf(!databaseUrl)("TaskWatcher", () => {
  let db: TestDatabase;
  let id: string;
  let orgId: string;
  /** What was started since the last look, as `<task>` or `<task> <label>`. */
  let started: string[];
  let causes: Cause[];
  /** Tasks whose last ticket is still open. */
  let busy: Set<string>;
  let now: Date;
  let head: string;
  let tags: { name: string; sha: string }[];
  let changes: ChangeRequest[];
  let checks: () => Promise<CheckResults>;
  let checked: number;
  let errors: number;
  let watcher: TaskWatcher;

  const insert = async (text: string, values: unknown[] = []) =>
    (await db.pool.query(`insert into ${text} returning id`, values)).rows[0].id as string;

  beforeAll(async () => {
    db = await createTestDatabase();
    await runMigrations(db.pool);
    orgId = await insert("organizations (slug, name) values ('acme', 'Acme')");
  }, 60_000);

  afterAll(async () => {
    await db?.drop();
  });

  beforeEach(async () => {
    id = await insert("projects (org_id, slug, name) values ($1, gen_random_uuid(), 'Shop')", [
      orgId,
    ]);
    busy = new Set();
    causes = [];
    now = new Date("2030-01-01T00:00:00Z");
    head = "a1";
    tags = [];
    changes = [];
    checks = async () => ({ state: "none", failures: [] });
    checked = 0;
    errors = 0;
    watcher = new TaskWatcher({
      pool: db.pool,
      mirror: { head: async () => head, tags: async () => tags },
      logger: { debug() {}, info() {}, warn() {}, error: () => void errors++ },
      now: () => now,
    });
  });

  async function look(tasks: Record<string, string>): Promise<string[]> {
    started = [];
    const store = {
      startTask: async ({ task, cause }: { task: Task; cause?: Cause }) => {
        const ticket = { ticketId: "t", externalId: `${task.name}-1` };
        if (busy.has(task.name)) return { ...ticket, started: false };
        started.push([task.name, cause?.label].filter(Boolean).join(" "));
        if (cause !== undefined) {
          causes.push(cause);
          await db.pool.query(
            `insert into tickets (org_id, project_id, tracker, external_id, title, task, cause)
             values ($1, $2, 'tasks', gen_random_uuid(), 'x', $3, $4)`,
            [orgId, id, task.name, JSON.stringify(cause)],
          );
        }
        return { ...ticket, started: true };
      },
    };
    const scm = {
      defaultBranch: async () => "main",
      remote: async () => ({ url: "", headers: {} }),
      listChangeRequests: async () => changes,
      checks: async () => {
        checked++;
        return checks();
      },
    };
    const repo = { host: "example.com", path: "acme/shop" };
    await watcher.look(store, {
      id,
      orgId,
      repo,
      scm,
      config: configWith(tasks),
    } as never as Project);
    return started;
  }

  const change = (number: number, overrides: Partial<ChangeRequest> = {}): ChangeRequest => ({
    id: String(number),
    number,
    url: `https://example.com/pull/${number}`,
    state: "open",
    title: `Change ${number}`,
    head: `feature-${number}`,
    base: "main",
    headSha: `c${number}`,
    author: "ada",
    fromFork: false,
    ...overrides,
  });

  it("starts tasks when they are due, once, and not for the past", async () => {
    const at = (time: string, tasks: Record<string, string>) => {
      now = new Date(time);
      return look(
        Object.fromEntries(
          Object.entries(tasks).map(([name, schedule]) => [name, `{ schedule: "${schedule}" }`]),
        ),
      );
    };
    const tasks = { hourly: "0 * * * *", daily: "0 6 * * *" };
    // First seen: what was due earlier today does not count.
    expect(await at("2030-01-01T07:59:30Z", tasks)).toEqual([]);
    expect(await at("2030-01-01T08:00:10Z", tasks)).toEqual(["hourly"]);
    expect(await at("2030-01-01T08:01:10Z", tasks)).toEqual([]);
    // nightmill was away for days: once each.
    expect(await at("2030-01-04T10:30:00Z", tasks)).toEqual(["hourly", "daily"]);
    expect(await at("2030-01-04T10:31:00Z", tasks)).toEqual([]);
    // A changed schedule does not reach back.
    expect(await at("2030-01-04T10:32:00Z", { daily: "0 9 * * *" })).toEqual([]);
    // Neither does a task that was gone for a while.
    expect(await at("2030-01-04T11:30:00Z", tasks)).toEqual([]);
    expect(await at("2030-01-04T12:00:00Z", tasks)).toEqual(["hourly"]);
  });

  it("starts on new commits, also on those that came while it was busy", async () => {
    const tasks = { docs: "{ push: true }" };
    expect(await look(tasks)).toEqual([]);
    expect(await look(tasks)).toEqual([]);
    head = "b2";
    busy.add("docs");
    expect(await look(tasks)).toEqual([]);
    head = "c3";
    busy.clear();
    expect(await look(tasks)).toEqual(["docs c3"]);
    expect(causes[0]?.about).toContain("from commit a1 to c3");
    expect(await look(tasks)).toEqual([]);
  });

  it("starts on new tags that match", async () => {
    const tasks = { notes: '{ tag: "v*" }' };
    tags = [{ name: "v1", sha: "a" }];
    expect(await look(tasks)).toEqual([]);
    tags.push({ name: "v2", sha: "b" }, { name: "nightly", sha: "b" });
    busy.add("notes");
    expect(await look(tasks)).toEqual([]);
    busy.clear();
    expect(await look(tasks)).toEqual(["notes v2"]);
    expect(await look(tasks)).toEqual([]);
    // A wider pattern does not reach back.
    expect(await look({ notes: '{ tag: "*" }' })).toEqual([]);
  });

  it("starts on pull requests, but not for forks, others, or the default branch", async () => {
    const tasks = {
      once: "{ pullRequest: opened, authors: [Ada] }",
      always: '{ pullRequest: updated, authors: ["*"], branches: "release/*" }',
    };
    changes = [change(1), change(2, { head: "release/1" })];
    expect(await look(tasks)).toEqual([]);
    changes.push(
      change(3),
      change(4, { fromFork: true }),
      change(5, { author: "eve" }),
      change(6, { head: "main" }),
      change(7, { head: "release/2", author: "eve" }),
    );
    expect(await look(tasks)).toEqual(["once #3", "always #7"]);
    expect(causes[0]).toMatchObject({ group: "pr:3", change: { id: "3", branch: "feature-3" } });
    expect(await look(tasks)).toEqual([]);
    // New commits: only for `updated`, and later if it is busy.
    changes = changes.map((c) => ({ ...c, headSha: `${c.headSha}-new` }));
    busy.add("always");
    expect(await look(tasks)).toEqual([]);
    busy.clear();
    expect(await look(tasks)).toEqual(["always #2", "always #7"]);
    expect(await look(tasks)).toEqual([]);
  });

  it("does not react to nightmill's own commits", async () => {
    const tasks = { review: '{ pullRequest: updated, authors: ["*"] }' };
    await look(tasks);
    const ticket = await insert(
      "tickets (org_id, project_id, tracker, external_id, title) values ($1, $2, 'x', 'T-1', 'x')",
      [orgId, id],
    );
    await insert(
      `runs (org_id, ticket_id, stage, attempt, agent_runtime, model, result_commit)
       values ($1, $2, 'build', 1, 'a', 'm', 'c1')`,
      [orgId, ticket],
    );
    changes = [change(1), change(2)];
    expect(await look(tasks)).toEqual(["review #2"]);

    // A command makes no commits: it checks nightmill's, too, and those from the default
    // branch, and those that were there before.
    changes = [change(1), change(6, { head: "main" }), change(4, { fromFork: true })];
    const checking = { test: '{ pullRequest: updated, authors: ["*"] }' };
    expect(await look(checking)).toEqual(["test #1", "test #6"]);
    expect(await look(checking)).toEqual([]);
  });

  it("starts on failed checks, also old ones, and does not ask again for passed ones", async () => {
    const tasks = { repair: "{ pullRequest: checks-failed, authors: [ada] }" };
    changes = [change(1)];
    checks = async () => ({ state: "pending", failures: [{ name: "lint" }] });
    expect(await look(tasks)).toEqual([]);
    checks = async () => ({ state: "failed", failures: [{ name: "lint" }] });
    expect(await look(tasks)).toEqual(["repair #1"]);
    expect(await look(tasks)).toEqual([]);

    changes = [change(2)];
    checks = async () => ({ state: "passed", failures: [] });
    await look(tasks);
    const before = checked;
    await look(tasks);
    expect(checked).toBe(before);
    // Someone ran them again.
    now = new Date(now.getTime() + 11 * 60_000);
    checks = async () => ({ state: "failed", failures: [{ name: "lint" }] });
    expect(await look(tasks)).toEqual(["repair #2"]);
  });

  it("keeps a problem with one task away from the others, and shows it", async () => {
    const tasks = {
      repair: "{ pullRequest: checks-failed, authors: [ada] }",
      docs: "{ push: true }",
    };
    const problem = async () =>
      (
        await db.pool.query("select problem from tasks where project_id = $1 and name = 'repair'", [
          id,
        ])
      ).rows[0].problem;
    changes = [change(1)];
    checks = async () => {
      throw new Error("the GitHub App needs these permissions: checks: read");
    };
    await look(tasks);
    head = "b2";
    expect(await look(tasks)).toEqual(["docs b2"]);
    expect(await problem()).toContain("checks: read");
    expect(errors).toBe(1);
    checks = async () => ({ state: "pending", failures: [] });
    await look(tasks);
    expect(await problem()).toBeNull();
  });
});
