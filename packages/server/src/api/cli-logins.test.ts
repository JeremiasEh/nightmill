import { runMigrations } from "@nightmill/db";
import { createTestDatabase, databaseUrl, type TestDatabase } from "@nightmill/db/testing";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { CLI_LOGIN_SECONDS, CliLogins, CliLoginsBusy, type IssueCliToken } from "./cli-logins.js";

describe.skipIf(!databaseUrl)("signing in a command line", () => {
  let db: TestDatabase;
  let userId: string;

  beforeAll(async () => {
    db = await createTestDatabase();
    await runMigrations(db.pool);
    const { rows } = await db.pool.query<{ id: string }>(
      "insert into users (email, display_name) values ('ada@example.com', 'Ada') returning id",
    );
    userId = rows[0]?.id as string;
  }, 60_000);

  afterAll(async () => {
    await db?.drop();
  });

  const issued: { userId: string; groups: readonly string[]; name: string }[] = [];
  const issue: IssueCliToken = async (approval, name) => {
    issued.push({ ...approval, name });
    return { token: `nmt_${issued.length}`, email: "ada@example.com" };
  };

  it("makes the token once, when the secret picks it up, on any server", async () => {
    // Two servers, one database.
    const one = new CliLogins(db.pool);
    const other = new CliLogins(db.pool);
    const { id, secret, code } = await one.start("cli-box", "10.0.0.1");
    expect(await other.poll(id, secret, issue)).toEqual({ state: "pending" });
    expect(await other.find(code.replace("-", "").toLowerCase())).toMatchObject({
      name: "cli-box",
    });
    expect(await other.decide(code, { userId, groups: ["devs"] })).toBe(true);
    expect(await one.decide(code, { userId, groups: [] })).toBe(false);
    expect(await one.decide(code, "deny")).toBe(false);
    expect(await one.find(code)).toBeUndefined();
    expect(issued).toEqual([]);
    expect(await one.poll(id, "wrong", issue)).toEqual({ state: "gone" });
    const [first, second] = await Promise.all([
      one.poll(id, secret, issue),
      other.poll(id, secret, issue),
    ]);
    expect([first, second].filter((each) => each.state === "approved")).toEqual([
      { state: "approved", token: "nmt_1", email: "ada@example.com" },
    ]);
    expect(issued).toEqual([{ userId, groups: ["devs"], name: "cli-box" }]);
    expect(await one.poll(id, secret, issue)).toEqual({ state: "gone" });
    // Nothing secret is kept: the token is made only when picked up.
    const { rows } = await db.pool.query("select * from cli_logins");
    expect(JSON.stringify(rows)).not.toContain("nmt_");
  });

  it("tells a refusal, and nothing for a person without access", async () => {
    const logins = new CliLogins(db.pool);
    const refused = await logins.start("cli-box", "10.0.0.1");
    expect(await logins.decide(refused.code, "deny")).toBe(true);
    expect(await logins.poll(refused.id, refused.secret, issue)).toEqual({ state: "denied" });

    const gone = await logins.start("cli-box", "10.0.0.1");
    await logins.decide(gone.code, { userId, groups: [] });
    expect(await logins.poll(gone.id, gone.secret, async () => undefined)).toEqual({
      state: "gone",
    });
  });

  it("ends after ten minutes, and limits how many wait", async () => {
    const logins = new CliLogins(db.pool);
    const { id, secret, code } = await logins.start("cli-box", "10.0.0.9");
    await db.pool.query(
      "update cli_logins set expires_at = now() - interval '1 second' where id = $1",
      [id],
    );
    expect(await logins.find(code)).toBeUndefined();
    expect(await logins.decide(code, { userId, groups: [] })).toBe(false);
    expect(await logins.poll(id, secret, issue)).toEqual({ state: "gone" });
    for (let each = 0; each < 5; each++) await logins.start("cli-box", "10.0.0.2");
    await expect(logins.start("cli-box", "10.0.0.2")).rejects.toThrow(CliLoginsBusy);
    await expect(logins.start("cli-box", "10.0.0.3")).resolves.toMatchObject({
      expiresIn: CLI_LOGIN_SECONDS,
    });
  });
});
