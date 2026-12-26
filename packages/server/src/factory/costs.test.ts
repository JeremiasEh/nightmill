import { runMigrations } from "@nightmill/db";
import { createTestDatabase, databaseUrl, type TestDatabase } from "@nightmill/db/testing";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { costSinceAPerson, ticketLimitReason, unusualDay, unusualTickets } from "./costs.js";

describe.skipIf(!databaseUrl)("unusual costs and ticket limits", () => {
  let db: TestDatabase;
  let org: string;
  let counter = 0;

  beforeAll(async () => {
    db = await createTestDatabase();
    await runMigrations(db.pool);
    const { rows } = await db.pool.query<{ id: string }>(
      "insert into organizations (slug, name) values ('costs', 'Costs') returning id",
    );
    org = rows[0]?.id as string;
  });
  afterAll(async () => {
    await db?.drop();
  });

  async function project(slug: string): Promise<string> {
    const { rows } = await db.pool.query<{ id: string }>(
      "insert into projects (org_id, slug, name) values ($1, $2, $2) returning id",
      [org, slug],
    );
    return rows[0]?.id as string;
  }
  /** A ticket with one run per cost, in USD, finished `daysAgo`. */
  async function ticket(
    projectId: string,
    costs: number[],
    { status = "done", daysAgo = 0 }: { status?: string; daysAgo?: number } = {},
  ): Promise<string> {
    const externalId = `C-${++counter}`;
    const { rows } = await db.pool.query<{ id: string }>(
      `insert into tickets (org_id, project_id, tracker, external_id, title, status)
       values ($1, $2, 'git', $3, $3, $4) returning id`,
      [org, projectId, externalId, status],
    );
    const id = rows[0]?.id as string;
    for (const [attempt, usd] of costs.entries()) {
      await db.pool.query(
        `insert into runs (org_id, ticket_id, stage, attempt, status, cost_microusd, created_at, finished_at)
         values ($1, $2, 'implement', $3, 'succeeded', $4,
           now() - $5 * interval '1 day', now() - $5 * interval '1 day')`,
        [org, id, attempt + 1, usd * 1e6, daysAgo],
      );
    }
    return id;
  }

  it("counts a ticket's costs since a person last stepped in", async () => {
    const p = await project("limits");
    const id = await ticket(p, [2, 3], { status: "running" });
    expect(await costSinceAPerson(db.pool, id)).toBe(5e6);
    const event = (actor: string, type: string, payload: object = {}) =>
      db.pool.query(
        `insert into ticket_events (org_id, ticket_id, type, actor_type, payload)
         values ($1, $2, $3, $4, $5)`,
        [org, id, type, actor, payload],
      );
    // The import, the system's events and ignored events are not a person's.
    await event("user", "ticket.imported");
    await event("system", "ticket.retried");
    await event("user", "ticket.retried", { ignored: "the ticket is not blocked" });
    expect(await costSinceAPerson(db.pool, id)).toBe(5e6);
    await event("user", "ticket.retried");
    expect(await costSinceAPerson(db.pool, id)).toBe(0);
    await db.pool.query(
      `insert into runs (org_id, ticket_id, stage, attempt, cost_microusd, created_at)
       values ($1, $2, 'implement', 3, 1500000, now() + interval '1 second')`,
      [org, id],
    );
    expect(await costSinceAPerson(db.pool, id)).toBe(1.5e6);

    expect(ticketLimitReason(49e6, 50e6)).toBeUndefined();
    expect(ticketLimitReason(1e9, null)).toBeUndefined();
    expect(ticketLimitReason(50.5e6, 50e6)).toBe(
      "this ticket has cost $50.50 since a person last looked at it, its limit is $50.00: try again to let it go on, or cancel it",
    );
  });

  it("finds tickets of the last day that cost far more than the project's usual", async () => {
    const p = await project("tickets");
    // Too few done tickets to know what is usual.
    for (let n = 0; n < 9; n++) await ticket(p, [1, 1], { daysAgo: 3 });
    const big = await ticket(p, [10, 5], { status: "running" });
    expect(await unusualTickets(db.pool, p, 3)).toEqual([]);
    await ticket(p, [2], { daysAgo: 3 });
    expect(await unusualTickets(db.pool, p, 3)).toEqual([
      {
        id: big,
        externalId: expect.any(String),
        title: expect.any(String),
        costMicroUsd: 15e6,
        usualMicroUsd: 2e6,
      },
    ]);
    expect(await unusualTickets(db.pool, p, 10)).toEqual([]);
    // Cheap tickets are not worth telling, however unusual.
    const q = await project("cheap");
    for (let n = 0; n < 10; n++) await ticket(q, [0.01], { daysAgo: 3 });
    await ticket(q, [0.5], { status: "running" });
    expect(await unusualTickets(db.pool, q, 3)).toEqual([]);
  });

  it("finds a day that costs far more than the project's usual day", async () => {
    const p = await project("days");
    for (let day = 1; day <= 6; day++) await ticket(p, [4], { daysAgo: day });
    await ticket(p, [20], { status: "running" });
    // Six days before today are too few.
    expect(await unusualDay(db.pool, p, 3)).toBeUndefined();
    await ticket(p, [4], { daysAgo: 7 });
    expect(await unusualDay(db.pool, p, 3)).toEqual({ costMicroUsd: 20e6, usualMicroUsd: 4e6 });
    expect(await unusualDay(db.pool, p, 6)).toBeUndefined();
  });
});
