import { parseFactoryYaml } from "@nightmill/core";
import type { ScmHost } from "@nightmill/sdk";
import type pg from "pg";
import { describe, expect, it } from "vitest";
import { InstanceConfig } from "./config.js";
import { type PackMirror, packChanges, readPack, StagePacks, withPacks } from "./packs.js";
import { factoryOptions } from "./projects.js";

const files = {
  "stages/pci-review.yaml":
    "kind: review\nprompt: repo://.nightmill/pci.md\nonFail: { block: true }\n",
  "flows/regulated.yaml":
    "title: Regulated\nstages:\n  build: { agent: developer }\n  pci: { uses: ./pci-review }\n",
  "README.md": "# Our stages\n",
};

describe("stage packs", () => {
  it("read stages and flows, whose own stages become the pack's, whatever it is called", () => {
    const content = readPack("acme", files);
    expect(content.stages).toEqual({
      "pci-review": { kind: "review", prompt: "repo://.nightmill/pci.md", onFail: { block: true } },
    });
    expect(content.flows.regulated).toEqual({
      title: "Regulated",
      stages: { build: { agent: "developer" }, pci: { uses: "org://acme/pci-review" } },
    });
  });

  it("say what is wrong in a pack, by its file", () => {
    expect(() => readPack("acme", { "stages/bad.yaml": "kind: review\ncolour: red\n" })).toThrow(
      /^stages\/bad\.yaml: .*colour/,
    );
    expect(() =>
      readPack("acme", { "flows/f.yaml": "stages:\n  pci: { uses: ./nope }\n" }),
    ).toThrow("a flow's stage pci uses ./nope, which the pack does not have");
    expect(() => readPack("acme", { "README.md": "hi" })).toThrow(
      "it has no stages/*.yaml and no flows/*.yaml",
    );
    expect(() => readPack("acme", { "stages/x.yaml": "kind: [" })).toThrow(
      /^stages\/x\.yaml: no YAML/,
    );
  });

  it("join the library as <pack>/<name>, for projects to use", () => {
    const config = InstanceConfig.parse({
      scm: { github: {} },
      projects: [{ slug: "shop", repository: "github.com/acme/shop" }],
      agents: { developer: { plugin: "claude-code" } },
      policies: { packs: { acme: { repository: "github.com/acme/stages", ref: "v1.0.0" } } },
    });
    const packed = withPacks(config, [
      {
        name: "acme",
        repository: "github.com/acme/stages",
        ref: "v1.0.0",
        content: readPack("acme", files),
      },
    ]);
    const options = factoryOptions(packed, "shop");
    const uses = parseFactoryYaml(
      "version: 1\nmodels: { default: a/b }\nstages:\n  build: { agent: developer }\n  pci: { uses: org://acme/pci-review }\n",
      options,
    );
    expect(uses.ok && uses.config.stages[1]).toMatchObject({
      kind: "review",
      from: "org://acme/pci-review",
    });
    const flow = parseFactoryYaml(
      "version: 1\nmodels: { default: a/b }\nflows: { default: org://acme/regulated }\n",
      options,
    );
    expect(flow.ok ? flow.config.stages.map(({ name }) => name) : flow.errors).toEqual([
      "build",
      "pci",
    ]);
    // The settings as they are stored do not change.
    expect(config.policies.stages).toEqual({});
  });

  it("list what a new version changes", () => {
    const before = readPack("acme", files);
    const { "flows/regulated.yaml": _, ...rest } = files;
    const after = readPack("acme", {
      ...rest,
      "stages/pci-review.yaml": "kind: review\nprompt: repo://.nightmill/pci.md\n",
      "stages/docs.yaml": "kind: notify\nto: [team]\n",
    });
    expect(
      packChanges(before, after).map(({ kind, name, change }) => `${kind} ${name} ${change}`),
    ).toEqual(["stage docs added", "stage pci-review changed", "flow regulated removed"]);
  });

  it("read a pack once per ref, at the commit its tag names", async () => {
    const kept = new Map<string, { commit: string; content: unknown }>();
    const pool = {
      query: async (sql: string, values: unknown[]) => {
        const key = `${values[0]} ${values[1]}`;
        if (sql.startsWith("select")) return { rows: kept.has(key) ? [kept.get(key)] : [] };
        kept.set(key, { commit: values[2] as string, content: values[3] });
        return { rows: [] };
      },
    } as unknown as pg.Pool;
    const commit = "a".repeat(40);
    let syncs = 0;
    const mirror: PackMirror = {
      sync: async () => {
        syncs++;
      },
      tags: async () => [{ name: "v1.0.0", sha: commit }],
      hasCommit: async (_repo, sha) => sha === commit,
      files: async () => Object.keys(files),
      readFile: async (_repo, _sha, file) => files[file as keyof typeof files],
    };
    const host = { remote: async () => ({ url: "https://example.com" }) } as unknown as ScmHost;
    const logger = { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} };
    const packs = new StagePacks({ pool, mirror, host: async () => host, logger: logger as never });
    const read = await packs.read("acme", "github.com/acme/stages", "v1.0.0", undefined);
    expect(read.commit).toBe(commit);
    await packs.read("acme", "github.com/acme/stages", "v1.0.0", undefined);
    expect(syncs).toBe(1);
    await expect(packs.read("acme", "github.com/acme/stages", "v9", undefined)).rejects.toThrow(
      "github.com/acme/stages has no tag v9",
    );
    await expect(
      packs.read("acme", "github.com/acme/stages", "b".repeat(40), undefined),
    ).rejects.toThrow(/is on no branch of github.com\/acme\/stages/);
    // The server loads what it read; the command line only that.
    const config = InstanceConfig.parse({
      policies: {
        packs: {
          acme: { repository: "github.com/acme/stages", ref: "v1.0.0" },
          other: { repository: "github.com/acme/other", ref: "v2" },
        },
      },
    });
    const loaded = await packs.load(config, { read: false });
    expect(loaded.map(({ name, commit: at, problem }) => ({ name, at, problem }))).toEqual([
      { name: "acme", at: commit, problem: undefined },
      { name: "other", at: undefined, problem: "not read yet: the server reads it when it starts" },
    ]);
  });
});
