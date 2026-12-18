import { describe, expect, it } from "vitest";
import { diffArchitecture, isModelFile } from "./model.js";
import { LIMITS, readModel } from "./read.js";

const SPEC = `specification {
  element actor
  element system
  element container
}`;

const SHOP = `model {
  customer = actor 'Customer'
  shop = system 'Shop' {
    web = container 'Web' { technology 'React' }
    api = container 'API'
    web -> api 'calls'
  }
  customer -> shop.web 'uses'
}
views {
  view index { include * }
  view shop of shop { title 'The shop'
    include * }
}`;

describe("architecture models", () => {
  it("are read with the official parser, and laid out", async () => {
    const model = await readModel({ "arch/spec.c4": SPEC, "arch/model.c4": SHOP });
    expect(model.errors).toEqual([]);
    expect(model.elements.map(({ id }) => id)).toEqual([
      "customer",
      "shop",
      "shop.web",
      "shop.api",
    ]);
    expect(model.elements[2]).toEqual({
      id: "shop.web",
      kind: "container",
      title: "Web",
      description: null,
      technology: "React",
      tags: [],
    });
    expect(model.relations.map(({ id, title }) => `${id}: ${title}`).sort()).toEqual([
      "customer -> shop.web: uses",
      "shop.web -> shop.api: calls",
    ]);
    const shop = model.views.find(({ id }) => id === "shop");
    expect(shop?.title).toBe("The shop");
    expect(shop?.nodes.find(({ element }) => element === "shop.api")).toMatchObject({
      parent: "shop",
      title: "API",
      width: expect.any(Number),
    });
    expect(shop?.edges).toContainEqual(
      expect.objectContaining({
        source: "shop.web",
        target: "shop.api",
        relations: ["shop.web -> shop.api"],
      }),
    );
  }, 30_000);

  it("say what changed, and in which views", async () => {
    const before = await readModel({ "spec.c4": SPEC, "model.c4": SHOP });
    const after = await readModel({
      "spec.c4": SPEC,
      "model.c4": SHOP.replace(
        "api = container 'API'",
        "api = container 'API' { technology 'Node' }\n    db = container 'Database'\n    api -> db 'reads'",
      ).replace("    web -> api 'calls'\n", ""),
    });
    const delta = diffArchitecture(before, after);
    expect(delta.elements).toEqual([
      {
        id: "shop.api",
        change: "changed",
        kind: "container",
        title: "API",
        fields: [{ field: "technology", before: null, after: "Node" }],
      },
      { id: "shop.db", change: "added", kind: "container", title: "Database", fields: [] },
    ]);
    expect(delta.relations.map(({ id, change }) => `${change} ${id}`)).toEqual([
      "added shop.api -> shop.db",
      "removed shop.web -> shop.api",
    ]);
    // The index shows only the system, which looks the same.
    expect(delta.views.map(({ id }) => id)).toEqual(["shop"]);
    expect(delta.views[0]?.before?.nodes).toHaveLength(4);
    expect(delta.views[0]?.after?.nodes).toHaveLength(5);
  }, 30_000);

  it("say where they are wrong", async () => {
    const model = await readModel({ "model.c4": "model {\n  a = nothing 'A'\n}" });
    expect(model.errors).toEqual([expect.stringMatching(/^model\.c4:2: /)]);
  }, 30_000);

  it("are only the model's files: config files can run code", async () => {
    expect(isModelFile("docs/arch/shop.c4")).toBe(true);
    expect(isModelFile("model.likec4")).toBe(true);
    expect(isModelFile("likec4.config.ts")).toBe(false);
    expect(isModelFile("likec4.config.json")).toBe(false);
    expect(await readModel({ "likec4.config.mjs": "process.exit(1)" })).toEqual({
      elements: [],
      relations: [],
      views: [],
      errors: [],
    });
  });

  it("are not read beyond their limits", async () => {
    const big = { "a.c4": "x".repeat(20), "b.c4": "y" };
    expect((await readModel(big, { ...LIMITS, files: 1 })).errors).toEqual([
      "the model has 2 files, more than the 1 read",
    ]);
    expect((await readModel(big, { ...LIMITS, bytes: 10 })).errors).toEqual([
      "the model has 21 bytes, more than the 10 read",
    ]);
    const slow = await readModel({ "spec.c4": SPEC, "model.c4": SHOP }, { ...LIMITS, ms: 1 });
    expect(slow.errors).toEqual([
      "the model could not be read: reading the model took longer than 0.001 seconds",
    ]);
  });
});
