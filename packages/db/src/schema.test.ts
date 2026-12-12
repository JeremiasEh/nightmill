import { readdirSync } from "node:fs";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createDatabase, type Database } from "./client.js";
import { migrationsFolder, runMigrations } from "./migrate.js";
import {
  artifacts,
  gateDecisions,
  memberships,
  organizations,
  projects,
  repositories,
  runs,
  ticketEvents,
  tickets,
  users,
} from "./schema.js";
import { createTestDatabase, databaseUrl, type TestDatabase } from "./test/database.js";

/** Runs `fn` and returns the Postgres error it fails with. */
async function pgError(
  fn: () => Promise<unknown>,
): Promise<{ code?: string; constraint?: string }> {
  try {
    await fn();
  } catch (error) {
    // Drizzle wraps driver errors; the Postgres details are on `cause`.
    const cause = (error as { cause?: unknown }).cause ?? error;
    return cause as { code?: string; constraint?: string };
  }
  throw new Error("expected the statement to fail");
}

describe.skipIf(!databaseUrl)("database schema", () => {
  let testDb: TestDatabase;
  let db: Database;

  beforeAll(async () => {
    testDb = await createTestDatabase();
    await runMigrations(testDb.pool);
    db = createDatabase(testDb.pool);
  });

  afterAll(async () => {
    await testDb?.drop();
  });

  /** An organization with one project, as most tests need it. */
  async function seedProject(slug: string) {
    const [org] = await db.insert(organizations).values({ slug, name: slug }).returning();
    if (!org) throw new Error("insert returned no row");
    const [project] = await db
      .insert(projects)
      .values({ orgId: org.id, slug: "app", name: "App" })
      .returning();
    if (!project) throw new Error("insert returned no row");
    return { org, project };
  }

  async function seedTicket(slug: string) {
    const { org, project } = await seedProject(slug);
    const [ticket] = await db
      .insert(tickets)
      .values({
        orgId: org.id,
        projectId: project.id,
        tracker: "git",
        externalId: "1",
        title: "First ticket",
      })
      .returning();
    if (!ticket) throw new Error("insert returned no row");
    return { org, project, ticket };
  }

  describe("migrations", () => {
    it("can run again on an up-to-date database without changes", async () => {
      await expect(runMigrations(testDb.pool)).resolves.toBeUndefined();
    });

    it("serialise when started concurrently", async () => {
      const fresh = await createTestDatabase();
      try {
        await Promise.all([runMigrations(fresh.pool), runMigrations(fresh.pool)]);
        const { rows } = await fresh.pool.query(
          "select count(*)::int as n from drizzle.__drizzle_migrations",
        );
        // Each migration applied exactly once.
        const files = readdirSync(migrationsFolder).filter((name) => name.endsWith(".sql"));
        expect(rows[0].n).toBe(files.length);
      } finally {
        await fresh.drop();
      }
    });
  });

  it("stores a ticket's full history: run, events, gate decision and artifact", async () => {
    const { org, project, ticket } = await seedTicket("history");
    const [user] = await db
      .insert(users)
      .values({ email: "Reviewer@Example.com", displayName: "Reviewer" })
      .returning();
    if (!user) throw new Error("insert returned no row");
    await db.insert(memberships).values({ orgId: org.id, userId: user.id, role: "reviewer" });
    await db.insert(repositories).values({
      orgId: org.id,
      projectId: project.id,
      provider: "github",
      url: "https://github.com/example/app",
      factoryPath: "factory.yaml",
    });

    const [run] = await db
      .insert(runs)
      .values({
        orgId: org.id,
        ticketId: ticket.id,
        stage: "implementation",
        attempt: 1,
        status: "succeeded",
        agentRuntime: "claude-code",
        inputTokens: 12_000,
        outputTokens: 3_000,
        costMicrousd: 81_000,
      })
      .returning();
    if (!run) throw new Error("insert returned no row");

    await db.insert(ticketEvents).values([
      { orgId: org.id, ticketId: ticket.id, type: "ticket.imported", actorType: "system" },
      {
        orgId: org.id,
        ticketId: ticket.id,
        type: "run.finished",
        stage: "implementation",
        runId: run.id,
        actorType: "agent",
        actorId: run.id,
        payload: { status: "succeeded" },
      },
    ]);
    await db.insert(gateDecisions).values({
      orgId: org.id,
      ticketId: ticket.id,
      runId: run.id,
      stage: "implementation",
      mode: "review",
      decision: "approved",
      decidedByUserId: user.id,
    });
    await db.insert(artifacts).values({
      orgId: org.id,
      ticketId: ticket.id,
      runId: run.id,
      kind: "diff",
      storage: "object",
      location: "runs/abc/diff.patch",
      contentSha256: "a".repeat(64),
    });

    const events = await db
      .select()
      .from(ticketEvents)
      .where(eq(ticketEvents.ticketId, ticket.id))
      .orderBy(ticketEvents.id);
    expect(events.map((e) => e.type)).toEqual(["ticket.imported", "run.finished"]);
    expect(events[1]?.payload).toEqual({ status: "succeeded" });
    expect(ticket.status).toBe("open");
  });

  describe("tenant isolation", () => {
    it("rejects a ticket that points to another organization's project", async () => {
      const a = await seedProject("tenant-a");
      const b = await seedProject("tenant-b");
      const error = await pgError(() =>
        db.insert(tickets).values({
          orgId: b.org.id,
          projectId: a.project.id,
          tracker: "git",
          externalId: "1",
          title: "Cross-tenant",
        }),
      );
      expect(error).toMatchObject({ code: "23503", constraint: "tickets_project_fk" });
    });

    it("rejects an event that points to a run of another ticket", async () => {
      const { org, project, ticket } = await seedTicket("tenant-runs");
      const [other] = await db
        .insert(tickets)
        .values({
          orgId: org.id,
          projectId: project.id,
          tracker: "git",
          externalId: "2",
          title: "Other",
        })
        .returning();
      const [run] = await db
        .insert(runs)
        .values({ orgId: org.id, ticketId: ticket.id, stage: "story", attempt: 1 })
        .returning();
      const error = await pgError(() =>
        db.insert(ticketEvents).values({
          orgId: org.id,
          ticketId: other?.id ?? "",
          runId: run?.id ?? null,
          type: "run.finished",
          actorType: "system",
        }),
      );
      expect(error).toMatchObject({ code: "23503", constraint: "ticket_events_run_fk" });
    });
  });

  describe("ticket events are append-only", () => {
    it.each([
      ["update", "update ticket_events set type = 'ticket.changed'"],
      ["delete", "delete from ticket_events"],
      ["truncate", "truncate ticket_events cascade"],
    ])("rejects %s", async (_name, statement) => {
      const { org, ticket } = await seedTicket(`append-only-${_name}`);
      await db.insert(ticketEvents).values({
        orgId: org.id,
        ticketId: ticket.id,
        type: "ticket.imported",
        actorType: "system",
      });
      const error = await pgError(() => testDb.pool.query(statement));
      expect(error).toMatchObject({ code: "23001" });
    });
  });

  describe("constraints", () => {
    it("rejects an auto gate decision with a human decider, and a review without one", async () => {
      const { org, ticket } = await seedTicket("gates");
      const [user] = await db
        .insert(users)
        .values({ email: "gates@example.com", displayName: "Gates" })
        .returning();
      const base = {
        orgId: org.id,
        ticketId: ticket.id,
        stage: "story",
        decision: "approved" as const,
      };
      for (const values of [
        { ...base, mode: "auto" as const, decidedByUserId: user?.id ?? null },
        { ...base, mode: "review" as const, decidedByUserId: null },
      ]) {
        const error = await pgError(() => db.insert(gateDecisions).values(values));
        expect(error).toMatchObject({
          code: "23514",
          constraint: "gate_decisions_decider_matches_mode",
        });
      }
    });

    it("imports a tracker ticket only once per project", async () => {
      const { org, project } = await seedTicket("dedupe");
      const error = await pgError(() =>
        db.insert(tickets).values({
          orgId: org.id,
          projectId: project.id,
          tracker: "git",
          externalId: "1",
          title: "Duplicate",
        }),
      );
      expect(error).toMatchObject({
        code: "23505",
        constraint: "tickets_project_id_tracker_external_id_key",
      });
    });

    it("treats e-mail addresses case-insensitively", async () => {
      await db.insert(users).values({ email: "same@example.com", displayName: "One" });
      const error = await pgError(() =>
        db.insert(users).values({ email: "SAME@example.com", displayName: "Two" }),
      );
      expect(error).toMatchObject({ code: "23505", constraint: "users_email_lower_key" });
    });

    it.each([
      ["an invalid slug", () => db.insert(organizations).values({ slug: "Not A Slug", name: "x" })],
      [
        "a malformed event type",
        async () => {
          const { org, ticket } = await seedTicket("event-type");
          return db
            .insert(ticketEvents)
            .values({ orgId: org.id, ticketId: ticket.id, type: "Imported", actorType: "system" });
        },
      ],
    ])("rejects %s", async (_name, insert) => {
      const error = await pgError(insert);
      expect(error.code).toBe("23514");
    });

    it("rejects negative usage and runs that finish before they start", async () => {
      const { org, ticket } = await seedTicket("usage");
      const base = { orgId: org.id, ticketId: ticket.id, stage: "story" };
      const negative = await pgError(() =>
        db.insert(runs).values({ ...base, attempt: 1, costMicrousd: -1 }),
      );
      expect(negative).toMatchObject({ code: "23514", constraint: "runs_usage_non_negative" });
      const backwards = await pgError(() =>
        db.insert(runs).values({
          ...base,
          attempt: 2,
          startedAt: new Date("2026-01-02"),
          finishedAt: new Date("2026-01-01"),
        }),
      );
      expect(backwards).toMatchObject({ code: "23514", constraint: "runs_finished_after_started" });
    });

    it("allows at most one factory.yaml repository per project", async () => {
      const { org, project } = await seedProject("factory-repo");
      const repo = {
        orgId: org.id,
        projectId: project.id,
        provider: "github",
        factoryPath: "factory.yaml",
      };
      await db.insert(repositories).values({ ...repo, url: "https://github.com/example/one" });
      const error = await pgError(() =>
        db.insert(repositories).values({ ...repo, url: "https://github.com/example/two" }),
      );
      expect(error).toMatchObject({
        code: "23505",
        constraint: "repositories_one_factory_per_project_key",
      });
    });
  });
});
