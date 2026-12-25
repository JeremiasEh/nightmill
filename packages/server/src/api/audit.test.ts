import { runMigrations } from "@nightmill/db";
import { createTestDatabase, databaseUrl, type TestDatabase } from "@nightmill/db/testing";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { audit, exportAudit, verifyAudit } from "./audit.js";

describe.skipIf(!databaseUrl)("the audit log's hash chain", () => {
  let db: TestDatabase;

  beforeAll(async () => {
    db = await createTestDatabase();
    await runMigrations(db.pool);
  });

  afterAll(async () => {
    await db?.drop();
  });

  it("chains each entry to the one before, also when they come at once", async () => {
    expect(await verifyAudit(db.pool)).toEqual({ ok: true, entries: 0, head: null });
    await audit(
      db.pool,
      { name: "the command line" },
      { action: "user.added", subject: "a@example.com" },
    );
    // At the same time, from several connections, and several in one statement.
    await Promise.all(
      Array.from({ length: 12 }, (_, n) =>
        audit(
          db.pool,
          { name: "ops@example.com" },
          {
            action: "settings.stored",
            subject: `version ${n}`,
            details: { n, nested: { b: [1, "two"], a: null } },
          },
        ),
      ),
    );
    await db.pool.query(
      `insert into audit_events (actor_name, action, subject)
       values ('x', 'secret.set', 'a'), ('x', 'secret.set', 'b'), ('x', 'secret.set', 'c')`,
    );
    const check = await verifyAudit(db.pool);
    expect(check).toMatchObject({ ok: true, entries: 16, head: { seq: 16 } });
    expect(check.head?.hash).toMatch(/^[0-9a-f]{64}$/);

    const first = await exportAudit(db.pool, { limit: 10 });
    expect(first.entries.map(({ seq }) => seq)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
    expect(first.entries[0]).toMatchObject({ actor: "the command line", action: "user.added" });
    const rest = await exportAudit(db.pool, { after: first.next });
    expect(rest.entries.map(({ seq }) => seq)).toEqual([11, 12, 13, 14, 15, 16]);
    expect(rest.entries.at(-1)?.hash).toBe(check.head?.hash);
    expect((await exportAudit(db.pool, { after: rest.next })).next).toBe(16);
    // The chain is the database's: what the inserting code says does not count.
    await db.pool.query(
      `insert into audit_events (actor_name, action, seq, hash) values ('x', 'user.removed', 1, 'made up')`,
    );
    expect(await verifyAudit(db.pool)).toMatchObject({ ok: true, entries: 17 });
  });

  it("shows an entry changed, removed or put in", async () => {
    // Only someone who can switch the database's own protection off gets this far.
    const tampered = async (change: string) => {
      const client = await db.pool.connect();
      try {
        await client.query("begin");
        await client.query("alter table audit_events disable trigger user");
        await client.query(change);
        await client.query("alter table audit_events enable trigger user");
        return await verifyAudit(client);
      } finally {
        await client.query("rollback");
        client.release();
      }
    };
    expect(
      await tampered("update audit_events set subject = 'b@example.com' where seq = 1"),
    ).toEqual({
      ok: false,
      entries: 0,
      head: null,
      broken: { seq: 1, reason: "entry 1 is not as it was written" },
    });
    expect(
      await tampered(`update audit_events set details = '{"n": 3}' where seq = 5`),
    ).toMatchObject({ ok: false, entries: 4, head: { seq: 4 }, broken: { seq: 5 } });
    expect(await tampered("delete from audit_events where seq in (7, 8)")).toMatchObject({
      ok: false,
      entries: 6,
      broken: { seq: 7, reason: "entries 7 to 8 are missing" },
    });
    expect(await tampered("delete from audit_events where seq = 17")).toMatchObject({
      ok: true,
      entries: 16,
    });
    expect(
      await tampered(
        `insert into audit_events (actor_name, action, seq, hash, created_at)
         select 'x', 'user.added', 18, hash, now() from audit_events where seq = 17`,
      ),
    ).toMatchObject({
      ok: false,
      broken: { seq: 18, reason: "entry 18 is not as it was written" },
    });
    // Nothing above stayed.
    expect(await verifyAudit(db.pool)).toMatchObject({ ok: true, entries: 17 });
  });
});
