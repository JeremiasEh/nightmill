import { randomBytes } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runMigrations } from "@nightmill/db";
import { createTestDatabase, databaseUrl, type TestDatabase } from "@nightmill/db/testing";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { checkSecretName, pluginSecrets, readSecretsKey, SecretStore } from "./secrets.js";

const author = { name: "test" };

describe("secret names", () => {
  it("are `<plugin>_<name>`, and never one of the internal files", () => {
    expect(() => checkSecretName("github_private_key")).not.toThrow();
    for (const name of ["github", "GitHub_key", "../x_y", "a__b", "x_"]) {
      expect(() => checkSecretName(name)).toThrow(/plugin/);
    }
    for (const name of ["postgres_password", "runner_token", "secrets_key"]) {
      expect(() => checkSecretName(name)).toThrow(/only a file/);
    }
  });
});

describe("the key", () => {
  let directory: string;
  beforeAll(async () => {
    directory = await mkdtemp(join(tmpdir(), "nightmill-key-"));
  });
  afterAll(async () => {
    await rm(directory, { recursive: true, force: true });
  });

  it("is read from its file, if there is one", async () => {
    expect(await readSecretsKey(directory)).toBeUndefined();
    await writeFile(join(directory, "secrets_key"), `${"ab".repeat(32)}\n`);
    expect(await readSecretsKey(directory)).toEqual(Buffer.alloc(32, 0xab));
    await writeFile(join(directory, "secrets_key"), "short");
    await expect(readSecretsKey(directory)).rejects.toThrow(/64 hexadecimal digits/);
  });
});

describe.skipIf(!databaseUrl)("SecretStore", () => {
  let db: TestDatabase;
  let directory: string;
  const key = randomBytes(32);

  beforeAll(async () => {
    db = await createTestDatabase();
    await runMigrations(db.pool);
    directory = await mkdtemp(join(tmpdir(), "nightmill-secrets-"));
  }, 60_000);

  afterAll(async () => {
    await db?.drop();
    await rm(directory, { recursive: true, force: true });
  });

  beforeEach(async () => {
    await db.pool.query("delete from secrets");
  });

  it("keeps values encrypted, and gives them back", async () => {
    const store = new SecretStore({ pool: db.pool, key });
    await store.set("github_private_key", "  -----BEGIN KEY-----\nabc\n", author);
    expect((await store.get("github_private_key"))?.reveal()).toBe("-----BEGIN KEY-----\nabc");
    const { rows } = await db.pool.query("select * from secrets");
    expect(JSON.stringify(rows)).not.toContain("BEGIN");
    expect(await store.get("github_other")).toBeUndefined();

    await store.set("github_private_key", "new", { name: "ada" });
    expect((await store.get("github_private_key"))?.reveal()).toBe("new");
    expect(await store.list()).toEqual([
      { name: "github_private_key", updatedAt: expect.any(Date), updatedBy: "ada" },
    ]);
    expect(await store.remove("github_private_key")).toBe(true);
    expect(await store.remove("github_private_key")).toBe(false);
  });

  it("cannot be read with another key, or under another name", async () => {
    const store = new SecretStore({ pool: db.pool, key });
    await store.set("github_private_key", "value", author);
    const other = new SecretStore({ pool: db.pool, key: randomBytes(32) });
    await expect(other.get("github_private_key")).rejects.toThrow(/cannot be decrypted/);
    // Moved to a name that a plugin would read instead.
    await db.pool.query(
      `insert into secrets (name, nonce, ciphertext, updated_by_name)
       select 'oidc_client_secret', nonce, ciphertext, 'x' from secrets`,
    );
    await expect(store.get("oidc_client_secret")).rejects.toThrow(/cannot be decrypted/);
  });

  it("refuses to store without a key, empty values and bad names", async () => {
    const keyless = new SecretStore({ pool: db.pool, key: undefined });
    expect(keyless.available).toBe(false);
    await expect(keyless.set("github_private_key", "v", author)).rejects.toMatchObject({
      code: "unavailable",
    });
    const store = new SecretStore({ pool: db.pool, key });
    await expect(store.set("github_private_key", " \n", author)).rejects.toThrow(/empty/);
    await expect(store.set("secrets_key", "v", author)).rejects.toMatchObject({ code: "invalid" });
  });

  it("gives plugins the file first, then the stored secret", async () => {
    const store = new SecretStore({ pool: db.pool, key });
    const secret = pluginSecrets(directory, "github", store);
    await expect(secret("private_key")).rejects.toThrow(/is not configured/);
    await store.set("github_private_key", "stored", author);
    expect((await secret("private_key")).reveal()).toBe("stored");
    await writeFile(join(directory, "github_private_key"), "from file\n");
    expect((await secret("private_key")).reveal()).toBe("from file");
    await writeFile(join(directory, "github_private_key"), "");
    await expect(secret("private_key")).rejects.toThrow(/empty/);
    await expect(secret("../x")).rejects.toThrow(/invalid/);
    // Without a store, only files count.
    await rm(join(directory, "github_private_key"));
    await expect(pluginSecrets(directory, "github", undefined)("private_key")).rejects.toThrow(
      /is not configured/,
    );
  });
});
