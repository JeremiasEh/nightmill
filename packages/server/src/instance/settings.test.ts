import { randomBytes } from "node:crypto";
import { runMigrations } from "@nightmill/db";
import { createTestDatabase, databaseUrl, type TestDatabase } from "@nightmill/db/testing";
import type { Logger } from "@nightmill/sdk";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { SecretStore } from "./secrets.js";
import { combine, SettingsError, SettingsStore, withoutSettings } from "./settings.js";

const project = { slug: "shop", repository: "example.com/acme/shop" };
const silent: Logger = { debug() {}, info() {}, warn() {}, error() {} };

describe("combine", () => {
  it("takes each setting from the file if it has it, otherwise from the store", () => {
    const file = { http: { port: 9000 }, scm: { github: { appId: "1" } } };
    const stored = { scm: { gitlab: {} }, projects: [project] };
    const settings = combine(file, stored, "nightmill.yaml");
    expect(settings.config.scm).toEqual({ github: { appId: "1" } });
    expect(settings.config.projects).toMatchObject([project]);
    expect(settings.config.http.port).toBe(9000);
    expect(settings.sources).toMatchObject({ scm: "file", projects: "store", run: "default" });
    expect(settings.stored).toEqual({ projects: [project] });
  });

  it("checks the two together", () => {
    // The project needs a host under `scm`, and the file has none.
    expect(() => combine({}, { projects: [project] }, "x")).toThrow(/projects\.0\.scm/);
  });

  it("leaves only what the file alone decides", () => {
    expect(withoutSettings({ database: { port: 1 }, projects: [], settings: {} })).toEqual({
      database: { port: 1 },
      settings: {},
    });
  });
});

describe.skipIf(!databaseUrl)("SettingsStore", () => {
  let db: TestDatabase;
  const author = { name: "test" };

  beforeAll(async () => {
    db = await createTestDatabase();
    await runMigrations(db.pool);
  }, 60_000);

  afterAll(async () => {
    await db?.drop();
  });

  beforeEach(async () => {
    await db.pool.query("delete from settings_versions");
  });

  it("is only the file until something is stored", async () => {
    const store = new SettingsStore({ pool: db.pool, file: { run: { cpus: 1 } }, source: "f" });
    const settings = await store.load();
    expect(settings).toMatchObject({ version: 0, locked: false, stored: {} });
    expect(settings.config.run.cpus).toBe(1);
    expect(await store.history()).toEqual([]);
  });

  it("stores versions one after the other, and the last one counts", async () => {
    const store = new SettingsStore({ pool: db.pool, file: {}, source: "f" });
    expect(await store.write({ base: 0, document: { run: { cpus: 1 } }, author })).toBe(1);
    expect(
      await store.write({
        base: 1,
        document: { run: { cpus: 3 } },
        author: { name: "ada" },
        comment: "more",
      }),
    ).toBe(2);
    const settings = await store.load();
    expect(settings.version).toBe(2);
    expect(settings.config.run.cpus).toBe(3);
    const history = await store.history();
    expect(
      history.map(({ version, authorName, comment }) => [version, authorName, comment]),
    ).toEqual([
      [2, "ada", "more"],
      [1, "test", ""],
    ]);
  });

  it("refuses a change made from an old version", async () => {
    const store = new SettingsStore({ pool: db.pool, file: {}, source: "f" });
    await store.write({ base: 0, document: {}, author });
    const stale = store.write({ base: 0, document: { run: { cpus: 2 } }, author });
    await expect(stale).rejects.toMatchObject({ code: "conflict" });
    const ahead = store.write({ base: 5, document: {}, author });
    await expect(ahead).rejects.toMatchObject({ code: "conflict" });
    // At the same time, only one of two wins.
    const results = await Promise.allSettled([
      store.write({ base: 1, document: { run: { cpus: 2 } }, author }),
      store.write({ base: 1, document: { run: { cpus: 4 } }, author }),
    ]);
    expect(results.map(({ status }) => status).sort()).toEqual(["fulfilled", "rejected"]);
    expect((await store.latest())?.version).toBe(2);
  });

  it("refuses what is invalid, set in the file, only for the file, or locked", async () => {
    const file = { scm: { github: {} } };
    const store = new SettingsStore({ pool: db.pool, file, source: "nightmill.yaml" });
    const refused = async (document: Record<string, unknown>, message: RegExp) => {
      const write = store.write({ base: 0, document, author });
      await expect(write).rejects.toBeInstanceOf(SettingsError);
      await expect(write).rejects.toThrow(message);
    };
    await refused({ run: { cpus: -1 } }, /run\.cpus/);
    await refused({ scm: {} }, /nightmill\.yaml sets `scm`/);
    await refused({ database: { port: 1 } }, /only nightmill\.yaml can set `database`/);
    await refused({ projects: [project, project] }, /used twice/);
    await refused(
      { run: { isolation: "gvisor" } },
      /only nightmill\.yaml can set `run\.isolation`/,
    );
    // Valid together with the file's `scm`.
    await store.write({ base: 0, document: { projects: [project] }, author });

    const locked = new SettingsStore({
      pool: db.pool,
      file: { ...file, settings: { locked: true } },
      source: "nightmill.yaml",
    });
    await expect(locked.write({ base: 1, document: {}, author })).rejects.toMatchObject({
      code: "locked",
    });
    expect(await locked.load()).toMatchObject({ locked: true });
  });

  it("lets the file win over what was stored before it set the same", async () => {
    await new SettingsStore({ pool: db.pool, file: {}, source: "f" }).write({
      base: 0,
      document: { run: { cpus: 1 }, orchestrator: { maxAttempts: 9 } },
      author,
    });
    const store = new SettingsStore({ pool: db.pool, file: { run: { cpus: 2 } }, source: "f" });
    const settings = await store.load();
    expect(settings.config.run.cpus).toBe(2);
    expect(settings.config.orchestrator.maxAttempts).toBe(9);
    expect(settings.stored).toEqual({ orchestrator: { maxAttempts: 9 } });
  });

  it("notices a changed secret", async () => {
    const store = new SettingsStore({ pool: db.pool, file: {}, source: "f" });
    const secrets = new SecretStore({ pool: db.pool, key: randomBytes(32) });
    await secrets.set("github_private_key", "one", author);
    const changed = vi.fn();
    const stop = await store.watch(0, changed, silent, 20);
    try {
      await new Promise((resolve) => setTimeout(resolve, 60));
      expect(changed).not.toHaveBeenCalled();
      await secrets.remove("github_private_key");
      await vi.waitFor(() => expect(changed).toHaveBeenCalledWith({ version: 0, secrets: true }));
    } finally {
      stop();
      await db.pool.query("delete from secrets");
    }
  });

  it("notices a new version", async () => {
    const store = new SettingsStore({ pool: db.pool, file: {}, source: "f" });
    const changed = vi.fn();
    const stop = await store.watch(0, changed, silent, 20);
    try {
      await store.write({ base: 0, document: {}, author });
      await vi.waitFor(() => expect(changed).toHaveBeenCalledWith({ version: 1, secrets: false }));
      await store.write({ base: 1, document: {}, author });
      await new Promise((resolve) => setTimeout(resolve, 100));
      expect(changed).toHaveBeenCalledTimes(1);
    } finally {
      stop();
    }
  });
});
