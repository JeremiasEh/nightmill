import { nextTime } from "@nightmill/core";
import type { Logger } from "@nightmill/sdk";
import type { Pool } from "pg";
import type { TicketStore } from "../engine/store.js";
import type { Project } from "./projects.js";

/**
 * Starts the tasks of a project whose time has come since the last look. If
 * nightmill did not run for a while, a task that was due several times starts
 * once. A task whose last ticket is still open is left out until the next time.
 */
export async function startDueTasks(options: {
  pool: Pool;
  store: Pick<TicketStore, "startTask">;
  project: Pick<Project, "id" | "orgId" | "config">;
  logger: Logger;
  now?: Date;
}): Promise<void> {
  const { pool, store, project, logger, now = new Date() } = options;
  const { tasks } = project.config;
  // A task that comes back later starts afresh, instead of making up for the time in between.
  await pool.query("delete from tasks where project_id = $1 and name <> all($2)", [
    project.id,
    tasks.map(({ name }) => name),
  ]);
  if (tasks.length === 0) return;
  // What was due before nightmill knew the task does not count.
  await pool.query(
    `insert into tasks (org_id, project_id, name, checked_at)
     select $1, $2, name, $4 from unnest($3::text[]) as name
     on conflict (project_id, name) do nothing`,
    [project.orgId, project.id, tasks.map(({ name }) => name), now],
  );
  const { rows } = await pool.query<{ name: string; checkedAt: Date }>(
    `select name, checked_at as "checkedAt" from tasks where project_id = $1`,
    [project.id],
  );
  const checked = new Map(rows.map(({ name, checkedAt }) => [name, checkedAt]));
  for (const task of tasks) {
    const due = nextTime(task.on, checked.get(task.name) ?? now);
    if (due !== undefined && due <= now) {
      const { orgId, id: projectId } = project;
      const { started, externalId } = await store.startTask(
        { orgId, projectId, task },
        { type: "system", id: "schedule" },
      );
      logger.info(started ? "started a task" : "left out a task: its last ticket is still open", {
        projectId,
        ticket: externalId,
      });
    }
    // Also if nothing was due: a schedule that changes later must not reach back.
    await pool.query("update tasks set checked_at = $3 where project_id = $1 and name = $2", [
      project.id,
      task.name,
      now,
    ]);
  }
}
