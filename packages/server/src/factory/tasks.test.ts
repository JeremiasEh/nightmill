import { type FactoryConfig, parseFactoryYaml, type Task } from "@nightmill/core";
import { runMigrations } from "@nightmill/db";
import { createTestDatabase, databaseUrl, type TestDatabase } from "@nightmill/db/testing";
import { expect, it } from "vitest";
import { startDueTasks } from "./tasks.js";

const silent = { debug() {}, info() {}, warn() {}, error() {} };

function configWith(tasks: Record<string, string>): FactoryConfig {
  const lines = Object.entries(tasks).map(
    ([name, schedule]) =>
      `  ${name}: { on: { schedule: "${schedule}" }, agent: developer, prompt: "repo://x.md" }\n`,
  );
  const result = parseFactoryYaml(
    `version: 1\nmodels: { default: a/b }\nstages: { build: { agent: developer } }\ntasks:\n${lines.join("") || "  {}"}`,
  );
  if (!result.ok) throw new Error(JSON.stringify(result.errors));
  return result.config;
}

it.skipIf(!databaseUrl)("starts tasks when they are due, once, and not for the past", async () => {
  const db: TestDatabase = await createTestDatabase();
  try {
    await runMigrations(db.pool);
    const insert = async (text: string, values: unknown[] = []) =>
      (await db.pool.query(`insert into ${text} returning id`, values)).rows[0].id as string;
    const orgId = await insert("organizations (slug, name) values ('acme', 'Acme')");
    const id = await insert("projects (org_id, slug, name) values ($1, 'shop', 'Shop')", [orgId]);
    let started: string[] = [];
    const store = {
      startTask: async ({ task }: { task: Task }) => {
        started.push(task.name);
        return { ticketId: "t", externalId: `${task.name}-1`, started: true };
      },
    };
    const look = async (now: string, tasks: Record<string, string>) => {
      started = [];
      const project = { id, orgId, config: configWith(tasks) };
      await startDueTasks({ pool: db.pool, store, project, logger: silent, now: new Date(now) });
      return started;
    };

    const tasks = { hourly: "0 * * * *", daily: "0 6 * * *" };
    // First seen: what was due earlier today does not count.
    expect(await look("2030-01-01T07:59:30Z", tasks)).toEqual([]);
    expect(await look("2030-01-01T08:00:10Z", tasks)).toEqual(["hourly"]);
    expect(await look("2030-01-01T08:01:10Z", tasks)).toEqual([]);
    // nightmill was away for days: once each.
    expect(await look("2030-01-04T10:30:00Z", tasks)).toEqual(["hourly", "daily"]);
    expect(await look("2030-01-04T10:31:00Z", tasks)).toEqual([]);
    // A changed schedule does not reach back.
    expect(await look("2030-01-04T10:32:00Z", { daily: "0 9 * * *" })).toEqual([]);
    // Neither does a task that was gone for a while.
    expect(await look("2030-01-04T11:30:00Z", tasks)).toEqual([]);
    expect(await look("2030-01-04T12:00:00Z", tasks)).toEqual(["hourly"]);
  } finally {
    await db.drop();
  }
});
