import { randomBytes } from "node:crypto";
import { runMigrations } from "@nightmill/db";
import { createTestDatabase, databaseUrl, type TestDatabase } from "@nightmill/db/testing";
import type { Logger } from "@nightmill/sdk";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { withNewNames } from "./config.js";
import { SecretStore } from "./secrets.js";
import { combine, SettingsError, SettingsStore, withoutSettings } from "./settings.js";

const project = { slug: "shop", repository: "example.com/acme/shop" };
const silent: Logger = { debug() {}, info() {}, warn() {}, error() {} };
/** Configuration as code: what the file sets counts. */
const asCode = { fromFile: true };

describe("combine", () => {
  it("takes only the stored settings, and from the file only what it alone decides", () => {
    const file = {
      http: { port: 9000 },
      scm: { github: { appId: "1" } },
      networks: { npm: ["registry.npmjs.org"] },
      run: { isolation: "microvm", cpus: 1 },
    };
    const stored = { scm: { gitlab: {} }, networks: { npm: ["registry.npmjs.org"] } };
    const settings = combine(file, stored, "nightmill.yaml");
    expect(settings.config.scm).toEqual({ gitlab: {} });
    expect(settings.config.http.port).toBe(9000);
    expect(settings.config.run).toMatchObject({ isolation: "microvm", cpus: 2 });
    expect(settings.sources).toMatchObject({ scm: "store", networks: "store", run: "default" });
    // The file's networks are those stored: nothing to say about them.
    expect(settings.ignored).toEqual(["scm"]);
    expect(settings.fromFile).toBe(false);
  });

  it("starts as a new installation: Claude Code, and npm's registry", () => {
    const { config } = combine({}, {}, "x");
    expect(Object.keys(config.agents)).toEqual(["developer"]);
    expect(config.agents.developer).toMatchObject({
      plugin: "claude-code",
      otherModels: { plugin: "opencode" },
    });
    expect(config.networks).toEqual({ npm: ["registry.npmjs.org"] });
  });

  it("with fromFile, takes each setting from the file if it has it, otherwise from the store", () => {
    const file = { http: { port: 9000 }, scm: { github: { appId: "1" } }, settings: asCode };
    const stored = { scm: { gitlab: {} }, projects: [project] };
    const settings = combine(file, stored, "nightmill.yaml");
    expect(settings.config.scm).toEqual({ github: { appId: "1" } });
    expect(settings.config.projects).toMatchObject([project]);
    expect(settings.config.http.port).toBe(9000);
    expect(settings.sources).toMatchObject({ scm: "file", projects: "store", run: "default" });
    expect(settings.stored).toEqual({ projects: [project] });
    expect(settings.ignored).toEqual([]);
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

describe("renamed settings", () => {
  it("takes the old name as the new one, says so, and refuses both at once", () => {
    const heard: string[] = [];
    expect(
      withNewNames({ library: { mcp: [] }, run: {} }, (old, now) => heard.push(`${old}→${now}`)),
    ).toEqual({ policies: { mcp: [] }, run: {} });
    expect(heard).toEqual(["library→policies"]);
    expect(withNewNames({ policies: {} })).toEqual({ policies: {} });
    expect(() => withNewNames({ library: {}, policies: {} })).toThrow(
      "`library` is the old name of `policies`: keep only `policies`",
    );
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

  it("with fromFile, is only the file until something is stored", async () => {
    const file = { run: { cpus: 1 }, settings: asCode };
    const store = new SettingsStore({ pool: db.pool, file, source: "f" });
    expect(await store.adopt()).toEqual([]);
    const settings = await store.load();
    expect(settings).toMatchObject({ version: 0, locked: false, fromFile: true, stored: {} });
    expect(settings.config.run.cpus).toBe(1);
    expect(await store.history()).toEqual([]);
  });

  it("stores once what the file sets, and reads only its own from then on", async () => {
    const file = {
      run: { isolation: "gvisor", cpus: 1 },
      networks: { npm: ["registry.npmjs.org"] },
      orchestrator: { maxAttempts: 4 },
    };
    // Stored before: stays as it is.
    await new SettingsStore({ pool: db.pool, file: {}, source: "f" }).write({
      base: 0,
      document: { orchestrator: { maxAttempts: 9 } },
      author,
    });
    const store = new SettingsStore({ pool: db.pool, file, source: "nightmill.yaml" });
    expect((await store.adopt()).sort()).toEqual(["networks", "run"]);
    const [latest] = await store.history();
    expect(latest).toMatchObject({ authorName: "nightmill.yaml", version: 2 });
    expect(latest?.comment).toMatch(/taken from nightmill\.yaml/);
    // Isolation stays the file's alone.
    expect(latest?.document).toEqual({
      orchestrator: { maxAttempts: 9 },
      run: { cpus: 1 },
      networks: { npm: ["registry.npmjs.org"] },
    });
    const settings = await store.load();
    expect(settings.config.orchestrator.maxAttempts).toBe(9);
    expect(settings.config.run).toMatchObject({ isolation: "gvisor", cpus: 1 });
    expect(settings.ignored).toEqual(["orchestrator"]);
    // Once is enough: a change in nightmill is not undone by the file.
    await store.write({ base: 2, document: { run: { cpus: 3 } }, author });
    expect(await store.adopt()).toEqual([]);
    expect((await store.load()).config.run).toMatchObject({ isolation: "gvisor", cpus: 3 });
    // A file that sets only the isolation has nothing to store.
    await db.pool.query("delete from settings_versions");
    const isolation = { run: { isolation: "gvisor" } };
    expect(
      await new SettingsStore({ pool: db.pool, file: isolation, source: "f" }).adopt(),
    ).toEqual([]);
  });

  it("reads `library`, stored before it was renamed, as `policies`", async () => {
    const before = { library: { mcp: ["issues"] } };
    // As a server before 1.0 stored it.
    await db.pool.query(
      `insert into settings_versions (version, document, author_name, comment) values (1, $1, 'old', '')`,
      [before],
    );
    // nightmill.yaml still says `library`, as it did when it was taken over.
    const file = withNewNames({ library: { mcp: ["old"] } });
    const store = new SettingsStore({ pool: db.pool, file, source: "nightmill.yaml" });
    // Stored once, under its old name: the file does not count again.
    expect(await store.adopt()).toEqual([]);
    const settings = await store.load();
    expect(settings.config.policies.mcp).toEqual(["issues"]);
    expect(settings.sources.policies).toBe("store");
    expect((await store.latest())?.document).toEqual({ policies: { mcp: ["issues"] } });
    // What is written under the old name is stored under the new one.
    await store.write({ base: 1, document: { library: { mcp: ["tracker"] } }, author });
    const { rows } = await db.pool.query(
      "select document from settings_versions where version = 2",
    );
    expect(rows[0].document).toEqual({ policies: { mcp: ["tracker"] } });
    // And `config move library` moves `policies`.
    expect(await store.move("library", author)).toBe(3);
    expect((await store.load()).config.policies.mcp).toEqual(["old"]);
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
    const file = { scm: { github: {} }, settings: asCode };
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
      file: { scm: { github: {} }, settings: { locked: true } },
      source: "nightmill.yaml",
    });
    await expect(locked.write({ base: 1, document: {}, author })).rejects.toMatchObject({
      code: "locked",
    });
    expect(await locked.load()).toMatchObject({ locked: true });
  });

  it("with fromFile, lets the file win over what was stored before it set the same", async () => {
    await new SettingsStore({ pool: db.pool, file: {}, source: "f" }).write({
      base: 0,
      document: { run: { cpus: 1 }, orchestrator: { maxAttempts: 9 } },
      author,
    });
    const file = { run: { cpus: 2 }, settings: asCode };
    const store = new SettingsStore({ pool: db.pool, file, source: "f" });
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
