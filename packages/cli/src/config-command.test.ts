import { runMigrations } from "@nightmill/db";
import { createTestDatabase, databaseUrl, type TestDatabase } from "@nightmill/db/testing";
import { type RawConfig, SettingsStore } from "@nightmill/server";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { UsageError } from "./commands.js";
import { runConfigCommand } from "./config-command.js";

describe.skipIf(!databaseUrl)("nightmill config", () => {
  let db: TestDatabase;
  const files: Record<string, string> = {};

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

  async function config(
    args: string[],
    file: RawConfig = { scm: { github: { appId: "1" } }, settings: { fromFile: true } },
  ) {
    let output = "";
    await runConfigCommand(args, {
      store: new SettingsStore({ pool: db.pool, file, source: "nightmill.yaml" }),
      file,
      read: async (path) => {
        const text = files[path];
        if (text === undefined) throw new Error(`no ${path}`);
        return text;
      },
      write: (text) => {
        output += text;
      },
    });
    return output;
  }

  it("applies, shows, exports and lists the settings", async () => {
    files["s.yaml"] = "run:\n  cpus: 3\n";
    expect(await config(["apply", "s.yaml", "--comment", "more room"])).toBe(
      "stored as version 1; the server restarts to apply it\n",
    );
    const shown = await config(["show"]);
    expect(shown).toContain("version 1");
    expect(shown).toContain("# set in nightmill\nrun:\n  isolation: gvisor\n  cpus: 3");
    expect(shown).toContain("# set in nightmill.yaml\nscm:");
    expect(shown).toContain("# default\nprojects: []");
    expect(await config(["export"])).toBe("run:\n  cpus: 3\n");
    expect(await config(["export", "--all"])).toBe(
      'run:\n  cpus: 3\nscm:\n  github:\n    appId: "1"\n',
    );
    expect(await config(["history"])).toMatch(
      /^version 1, \d{4}-\d\d-\d\d \d\d:\d\d UTC by the command line: more room\n$/,
    );
  });

  it("moves a setting from the file into nightmill, keeping what is stored", async () => {
    const projects = [{ slug: "shop", repository: "github.com/acme/shop" }];
    const asCode = { fromFile: true };
    const before: RawConfig = { scm: { github: { appId: "1" } }, projects, settings: asCode };
    files["s.yaml"] = "run:\n  cpus: 3\n";
    await config(["apply", "s.yaml"], before);
    expect(await config(["move", "projects"], before)).toBe(
      "stored `projects` as version 2. Now remove it from nightmill.yaml and restart the server; then it is changed in nightmill.\n",
    );
    // Until then the file counts, with the same value.
    expect(await config(["show"], before)).toContain("# set in nightmill.yaml\nprojects:");
    // Once it is gone from the file, the stored one counts, and the rest stays.
    const after: RawConfig = { scm: { github: { appId: "1" } }, settings: asCode };
    const shown = await config(["show"], after);
    expect(shown).toContain("# set in nightmill\nprojects:\n  - slug: shop");
    expect(shown).toContain("cpus: 3");
    expect(await config(["history"], after)).toMatch(
      /version 2, .* by the command line: `projects` moved here from nightmill.yaml/,
    );

    await expect(config(["move", "projects"], after)).rejects.toThrow(
      "nightmill.yaml does not set `projects`",
    );
    await expect(config(["move", "database"], before)).rejects.toThrow(
      "`database` is not a setting that can be stored",
    );
    await expect(config(["move"], before)).rejects.toThrow(UsageError);
  });

  it("says plainly why it refuses", async () => {
    files["bad.yaml"] = "scm: {}\n";
    await expect(config(["apply", "bad.yaml"])).rejects.toThrow(UsageError);
    await expect(config(["apply", "bad.yaml"])).rejects.toThrow(/nightmill\.yaml sets `scm`/);
    files["list.yaml"] = "- a\n";
    await expect(config(["apply", "list.yaml"])).rejects.toThrow(/mapping/);
    await expect(config(["apply"])).rejects.toThrow(/which file/);
    await expect(config(["frobnicate"])).rejects.toThrow(/use: nightmill config/);
    expect(await config(["history"])).toBe(
      "No settings were stored; only nightmill.yaml counts.\n",
    );
  });

  it("says which settings of nightmill.yaml do not count", async () => {
    files["s.yaml"] = "scm: { gitlab: {} }\n";
    await config(["apply", "s.yaml"], {});
    // Without configuration as code, the stored one counts.
    const file: RawConfig = { scm: { github: { appId: "1" } } };
    const shown = await config(["show"], file);
    expect(shown).toContain("# set in nightmill; nightmill.yaml sets it differently");
    expect(shown).toContain("scm:\n  gitlab: {}");
    expect(await config(["export", "--all"], file)).toBe("scm:\n  gitlab: {}\n");
  });

  it("works when the stored settings no longer fit the file, to repair them", async () => {
    files["p.yaml"] = "projects: [{ slug: shop, repository: example.com/acme/shop }]\n";
    await config(["apply", "p.yaml"]);
    // Without `scm` in the file, the stored project names no host.
    await expect(config(["show"], {})).rejects.toThrow(/projects\.0\.scm/);
    expect(await config(["export"], {})).toContain("slug: shop");
    files["empty.yaml"] = "{}\n";
    expect(await config(["apply", "empty.yaml"], {})).toContain("version 2");
  });
});
