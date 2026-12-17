import { randomBytes } from "node:crypto";
import { runMigrations } from "@nightmill/db";
import { createTestDatabase, databaseUrl, type TestDatabase } from "@nightmill/db/testing";
import { SecretStore } from "@nightmill/server";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { UsageError } from "./commands.js";
import { runSecretCommand } from "./secret-command.js";

describe.skipIf(!databaseUrl)("nightmill secret", () => {
  let db: TestDatabase;
  let store: SecretStore;

  beforeAll(async () => {
    db = await createTestDatabase();
    await runMigrations(db.pool);
    store = new SecretStore({ pool: db.pool, key: randomBytes(32) });
  }, 60_000);

  afterAll(async () => {
    await db?.drop();
  });

  async function secret(args: string[], input = "") {
    let output = "";
    await runSecretCommand(args, {
      store,
      readInput: async () => input,
      write: (text) => {
        output += text;
      },
    });
    return output;
  }

  it("sets from standard input, lists without values, and removes", async () => {
    expect(await secret(["list"])).toBe("No secrets are set in nightmill.\n");
    expect(await secret(["set", "github_private_key"], "the key\n")).toContain("is set");
    expect((await store.get("github_private_key"))?.reveal()).toBe("the key");
    const listed = await secret(["list"]);
    expect(listed).toMatch(/^github_private_key {2}set .* UTC by the command line\n$/);
    expect(listed).not.toContain("the key");
    expect(await secret(["remove", "github_private_key"])).toContain("removed");
    await expect(secret(["remove", "github_private_key"])).rejects.toThrow(/not set/);
  });

  it("says plainly why it refuses", async () => {
    await expect(secret(["set", "runner_token"], "x")).rejects.toThrow(UsageError);
    await expect(secret(["set", "github_private_key"], "")).rejects.toThrow(/empty/);
    await expect(secret(["set"])).rejects.toThrow(/which/);
    await expect(secret(["show", "x_y"])).rejects.toThrow(/use: nightmill secret/);
  });
});
