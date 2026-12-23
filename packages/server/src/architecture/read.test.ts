import { fromSources } from "@likec4/language-services";
import JSON5 from "json5";
import { describe, expect, it } from "vitest";
import { diffArchitecture, isLayoutFile, isModelFile } from "./model.js";
import { architectureDelta, LIMITS, readModel } from "./read.js";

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

/** A layout of the view `index` as LikeC4 saves one arranged by hand: every node moved. */
async function arranged(sources: Record<string, string>, dx: number, dy: number) {
  const likec4 = await fromSources(sources, { printErrors: false });
  try {
    const view = (await likec4.layoutedModel()).view("index").$view;
    const move = <T extends { x: number; y: number }>(box: T) => ({
      ...box,
      x: box.x + dx,
      y: box.y + dy,
    });
    return JSON5.stringify({
      ...view,
      bounds: move(view.bounds),
      nodes: view.nodes.map(move),
      edges: view.edges.map((edge) => ({
        ...edge,
        points: edge.points.map(([x, y]) => [x + dx, y + dy]),
      })),
    });
  } finally {
    await likec4.dispose();
  }
}

describe("architecture models", () => {
  it("are drawn as someone arranged them by hand, while that still fits", async () => {
    const sources = { "arch/spec.c4": SPEC, "arch/model.c4": SHOP };
    const automatic = await readModel(sources);
    const index = (model: typeof automatic) => model.views.find(({ id }) => id === "index");
    expect(index(automatic)?.layout).toBeUndefined();
    const snap = await arranged(sources, -300, 40);
    expect(isLayoutFile("arch/.likec4/index.likec4.snap")).toBe(true);
    expect(isModelFile("arch/.likec4/index.likec4.snap")).toBe(false);

    const manual = await readModel({ ...sources, "arch/.likec4/index.likec4.snap": snap });
    expect(index(manual)?.layout).toBe("manual");
    // Moved 300 to the left, it is shifted back into view; 40 down stays.
    const customer = (model: typeof automatic) =>
      index(model)?.nodes.find(({ element }) => element === "customer");
    expect(customer(manual)?.x).toBe(customer(automatic)?.x);
    expect(customer(manual)?.y).toBe((customer(automatic)?.y ?? 0) + 40);
    // Other views have no layout of their own.
    expect(manual.views.find(({ id }) => id === "shop")?.layout).toBeUndefined();

    // Once the model has more than the layout shows, the layout would hide it.
    const grown = SHOP.replace(
      "customer = actor 'Customer'",
      "customer = actor 'Customer'\n  admin = actor 'Admin'\n  admin -> shop.api 'manages'",
    );
    const outdated = await readModel({
      "arch/spec.c4": SPEC,
      "arch/model.c4": grown,
      "arch/.likec4/index.likec4.snap": snap,
    });
    expect(index(outdated)?.layout).toBe("outdated");
    expect(index(outdated)?.nodes.map(({ element }) => element)).toContain("admin");

    // A layout that cannot be read is no reason not to draw the view.
    const broken = await readModel({ ...sources, "arch/.likec4/index.likec4.snap": "{ nodes: [" });
    expect(broken.errors).toEqual([]);
    expect(index(broken)?.layout).toBeUndefined();
  });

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

  it("say which relations break the project's rules, and which are new", async () => {
    const commits: Record<string, Record<string, string>> = {
      base: { "arch/spec.c4": SPEC, "arch/model.c4": SHOP },
      head: {
        "arch/spec.c4": SPEC,
        "arch/model.c4": SHOP.replace(
          "web -> api 'calls'",
          "web -> api 'calls'\n    customer -> api 'pokes'",
        ),
      },
    };
    const mirror = {
      files: async (_repo: unknown, commit: string) => Object.keys(commits[commit] ?? {}),
      readFile: async (_repo: unknown, commit: string, path: string) => commits[commit]?.[path],
    } as unknown as Parameters<typeof architectureDelta>[0];
    const repo = { host: "example.com", path: "acme/shop" };
    const rules = [
      {
        deny: "customer -> shop.**",
        source: "customer",
        target: "shop.**",
        because: "through the web",
      },
      { deny: "shop.web -> shop.api", source: "shop.web", target: "shop.api", because: "testing" },
    ];
    const delta = await architectureDelta(mirror, repo, "base", "head", ["arch/model.c4"], rules);
    expect(delta?.breaches).toEqual([
      expect.objectContaining({ relation: "customer -> shop.web", before: true }),
      expect.objectContaining({ relation: "customer -> shop.api", title: "pokes", before: false }),
      expect.objectContaining({
        relation: "shop.web -> shop.api",
        before: true,
        because: "testing",
      }),
    ]);
    // Without rules, there is nothing to say about them.
    const plain = await architectureDelta(mirror, repo, "base", "head", ["arch/model.c4"]);
    expect(plain).not.toHaveProperty("breaches");
  });

  it("are one with the model files of the project's other repositories", async () => {
    const commits: Record<string, Record<string, string>> = {
      main: { "arch/spec.c4": SPEC, "arch/model.c4": SHOP },
      "pay-base": { "README.md": "pay" },
      "pay-head": {
        "arch/pay.c4": `model {
  extend shop {
    pay = container 'Payments'
  }
  customer -> shop.pay 'pays'
}`,
      },
    };
    const mirror = {
      files: async (_repo: unknown, commit: string) => Object.keys(commits[commit] ?? {}),
      readFile: async (_repo: unknown, commit: string, path: string) => commits[commit]?.[path],
    } as unknown as Parameters<typeof architectureDelta>[0];
    const repo = { host: "example.com", path: "acme/shop" };
    const pay = { host: "example.com", path: "acme/pay" };
    const rules = [
      { deny: "customer -> shop.**", source: "customer", target: "shop.**", because: "web" },
    ];
    const others = [{ name: "pay", repo: pay, base: "pay-base", sha: "pay-head" }];
    // Only the other repository changed its model: the project's model changes with it.
    const delta = await architectureDelta(
      mirror,
      repo,
      "main",
      "main",
      ["pay:arch/pay.c4"],
      rules,
      others,
    );
    expect(delta?.errors).toEqual([]);
    expect(delta?.elements).toEqual([expect.objectContaining({ id: "shop.pay", change: "added" })]);
    expect(delta?.breaches).toEqual([
      expect.objectContaining({ relation: "customer -> shop.web", before: true }),
      expect.objectContaining({ relation: "customer -> shop.pay", before: false }),
    ]);
    // A change of none of the model files changes nothing of it.
    expect(architectureDelta(mirror, repo, "main", "main", ["pay:README.md"], rules, others)).toBe(
      null,
    );
  });
});
