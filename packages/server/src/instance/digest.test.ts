import type { TicketEvent } from "@nightmill/core";
import { runMigrations } from "@nightmill/db";
import { createTestDatabase, databaseUrl, type TestDatabase } from "@nightmill/db/testing";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { DigestSettings, DigestTracker, lastDay, periodOf } from "./digest.js";

const berlin = DigestSettings.parse({ of: ["shop"], at: "20:00", timeZone: "Europe/Berlin" });
const iso = (day: string, settings = berlin) => {
  const { from, to } = periodOf(day, settings);
  return [from.toISOString(), to.toISOString()];
};

describe("the days of a digest", () => {
  it("end at the given time in the time zone, also when the clocks change", () => {
    expect(iso("2026-12-13")).toEqual(["2026-12-12T19:00:00.000Z", "2026-12-13T19:00:00.000Z"]);
    // To summer time: 23 hours. Back: 25.
    expect(iso("2026-03-29")).toEqual(["2026-03-28T19:00:00.000Z", "2026-03-29T18:00:00.000Z"]);
    expect(iso("2026-10-25")).toEqual(["2026-10-24T18:00:00.000Z", "2026-10-25T19:00:00.000Z"]);
    expect(iso("2026-03-01", DigestSettings.parse({ of: ["shop"] }))).toEqual([
      "2026-02-28T00:00:00.000Z",
      "2026-03-01T00:00:00.000Z",
    ]);
  });

  it("are taken up once they are over", () => {
    expect(lastDay(new Date("2026-12-13T18:59:59Z"), berlin)).toBe("2026-12-12");
    expect(lastDay(new Date("2026-12-13T19:00:00Z"), berlin)).toBe("2026-12-13");
    // Already the next day in Berlin.
    expect(lastDay(new Date("2026-12-13T23:30:00Z"), berlin)).toBe("2026-12-13");
  });

  it("need settings that make sense", () => {
    for (const wrong of [{}, { of: [] }, { of: ["a"], at: "8pm" }, { of: ["a"], timeZone: "Bonn" }])
      expect(DigestSettings.safeParse(wrong).success).toBe(false);
  });
});

describe.skipIf(!databaseUrl)("DigestTracker", () => {
  let db: TestDatabase;
  const ids = { org: "", shop: "", ticket: "", user: "" };

  beforeAll(async () => {
    db = await createTestDatabase();
    await runMigrations(db.pool);
    const insert = async (text: string, values: unknown[] = []) =>
      (await db.pool.query(`insert into ${text} returning id`, values)).rows[0].id as string;
    ids.org = await insert("organizations (slug, name) values ('default', 'Default')");
    ids.shop = await insert("projects (org_id, slug, name) values ($1, 'shop', 'Shop')", [ids.org]);
    ids.user = await insert("users (email, display_name) values ('ada@example.com', 'Ada')");
    ids.ticket = await insert(
      "tickets (org_id, project_id, tracker, external_id, title) values ($1, $2, 'git', '0001-cart', 'Add a cart')",
      [ids.org, ids.shop],
    );
    const run = (attempt: number, cost: number, ended: string) =>
      insert(
        `runs (org_id, ticket_id, stage, attempt, status, cost_microusd, started_at, finished_at)
         values ($1, $2, 'implement', $3, 'succeeded', $4, $5::timestamptz - interval '1 minute', $5)`,
        [ids.org, ids.ticket, attempt, cost, ended],
      );
    await run(1, 9_000_000, "2026-12-12T18:00:00Z"); // the day before
    await run(2, 500_000, "2026-12-13T10:00:00Z");
    const event = (at: string, event: TicketEvent, extra = {}, actor = ["system", "engine"]) =>
      db.pool.query(
        `insert into ticket_events (org_id, ticket_id, type, actor_type, actor_id, payload, created_at)
         values ($1, $2, $3, $4, $5, $6, $7)`,
        [ids.org, ids.ticket, event.type, ...actor, JSON.stringify({ event, ...extra }), at],
      );
    const of = { stage: "implement", attempt: 2 };
    await event("2026-12-12T18:00:00Z", { type: "run.failed", ...of, reason: "too early" });
    await event("2026-12-13T10:00:00Z", {
      type: "run.succeeded",
      ...of,
      summary: "Added a cart.\nWith tests.",
    });
    await event("2026-12-13T10:01:00Z", { type: "change.merged" }, { ignored: "late" });
    await event(
      "2026-12-13T11:00:00Z",
      {
        type: "gate.decided",
        stage: "implement",
        decision: "rejected",
        feedback: [{ author: "Ada", body: "Use fewer queries." }],
      },
      {},
      ["user", ids.user],
    );
    await event("2026-12-13T19:00:00Z", { type: "ticket.cancelled" }); // the next day
  }, 60_000);

  afterAll(async () => {
    await db?.drop();
  });

  const tracker = (now: string, messages: string[] = []) =>
    new DigestTracker({
      settings: berlin,
      pool: db.pool,
      now: () => new Date(now),
      sources: async () => [
        {
          id: ids.shop,
          slug: "shop",
          commits: async () =>
            messages.map((message) => ({ sha: "a".repeat(40), author: "Jo", message })),
        },
      ],
    });

  it("says what happened on the last day, and only then", async () => {
    const open = tracker("2026-12-13T19:30:00Z", ["Speed up search\n\nIt took 2 s."]);
    const [ticket, ...others] = await open.listTickets();
    expect(others).toEqual([]);
    expect(ticket).toMatchObject({ externalId: "2026-12-13", title: "Digest of 2026-12-13" });
    const body = ticket?.body.split("\n\n").slice(1).join("\n\n");
    expect(body).toBe(
      [
        "## Project shop",
        "### New on the default branch",
        "- `aaaaaaaaaa` by Jo: Speed up search\n  \n  It took 2 s.",
        "### Tickets nightmill worked on",
        [
          "**0001-cart: Add a cart**\n",
          "- implement, run 2: the agent finished. Its summary: Added a cart.\n  With tests.",
          "- implement: changes requested by Ada. Ada: Use fewer queries.",
          "- Finished runs: 1, cost: $0.50.",
        ].join("\n"),
      ].join("\n\n"),
    );
    expect(await open.getTicket("2026-12-13")).toEqual(ticket);
  });

  it("has no ticket for a day on which nothing happened, or that is none", async () => {
    expect(await tracker("2026-12-20T19:30:00Z").listTickets()).toEqual([]);
    for (const id of ["2026-13-45", "0001-cart"]) {
      expect(await tracker("2026-12-20T19:30:00Z").getTicket(id)).toBeUndefined();
    }
  });
});
