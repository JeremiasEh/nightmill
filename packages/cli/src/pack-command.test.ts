import { runMigrations } from "@nightmill/db";
import { createTestDatabase, databaseUrl, type TestDatabase } from "@nightmill/db/testing";
import { type LoadedPack, type RawConfig, SettingsStore } from "@nightmill/server";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { UsageError } from "./commands.js";
import { runPackCommand } from "./pack-command.js";

describe.skipIf(!databaseUrl)("nightmill pack", () => {
  let db: TestDatabase;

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

  const stage = (prompt: string) => ({ kind: "review", prompt });
  const loaded: LoadedPack[] = [
    {
      name: "acme",
      repository: "github.com/acme/stages",
      ref: "v1",
      commit: "a".repeat(40),
      content: { stages: { pci: stage("repo://v1.md") }, flows: {} },
    },
  ];

  async function pack(args: string[], file: RawConfig = {}) {
    const store = new SettingsStore({ pool: db.pool, file, source: "nightmill.yaml" });
    let output = "";
    await runPackCommand(args, {
      store,
      loaded: async () => loaded,
      read: async (_name, _repository, ref) => ({
        commit: "b".repeat(40),
        content: {
          stages: { pci: stage(`repo://${ref}.md`), docs: stage("repo://d.md") },
          flows: {},
        },
      }),
      tags: async () => [
        { name: "v2", commit: "b".repeat(40) },
        { name: "v1", commit: "a".repeat(40) },
      ],
      write: (text) => {
        output += text;
      },
    });
    return { output, store };
  }

  it("lists the packs, their tags, and takes one at another", async () => {
    const store = new SettingsStore({ pool: db.pool, file: {}, source: "nightmill.yaml" });
    await store.write({
      base: 0,
      document: {
        policies: { packs: { acme: { repository: "github.com/acme/stages", ref: "v1" } } },
      },
      author: { name: "test" },
    });
    expect((await pack(["list"])).output).toBe(
      `acme  github.com/acme/stages @ v1  ${"a".repeat(12)}: 1 stages, 0 flows\n`,
    );
    expect((await pack(["tags", "acme"])).output).toBe(
      `v2  ${"b".repeat(12)}\nv1  (now)  ${"a".repeat(12)}\n`,
    );
    const changes = "stage acme/docs: added\nstage acme/pci: changed\n";
    expect((await pack(["update", "acme", "v2", "--dry-run"])).output).toBe(changes);
    expect((await store.latest())?.version).toBe(1);
    const { output } = await pack(["update", "acme", "v2"]);
    expect(output).toBe(`${changes}stored as version 2; the server restarts to apply it\n`);
    const latest = await store.latest();
    expect(latest?.comment).toBe(`stage pack acme now at v2 (${"b".repeat(12)})`);
    expect(latest?.document.policies).toEqual({
      packs: { acme: { repository: "github.com/acme/stages", ref: "v2" } },
    });
    await expect(pack(["update", "nope", "v2"])).rejects.toThrow(
      new UsageError("there is no stage pack nope"),
    );
  });

  it("leaves a pack nightmill.yaml sets to the file", async () => {
    const file = {
      settings: { fromFile: true },
      policies: { packs: { acme: { repository: "github.com/acme/stages", ref: "v1" } } },
    };
    await expect(pack(["update", "acme", "v2"], file)).rejects.toThrow(
      "nightmill.yaml sets `policies`: change the pack's ref there",
    );
  });
});
