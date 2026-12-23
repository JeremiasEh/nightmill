import { describe, expect, it } from "vitest";
import { parseRule, ruleBreaches, selects } from "./architecture-rules.js";
import { parseFactoryYaml } from "./parse.js";

const element = (id: string, kind = "container", tags: string[] = []) => ({ id, kind, tags });

describe("architecture rules", () => {
  it("pick elements by name, with * for one part and ** for any, by kind or by tag", () => {
    expect(selects("shop.web", element("shop.web"))).toBe(true);
    expect(selects("shop.web", element("shop.web.ui"))).toBe(false);
    expect(selects("*.web", element("shop.web"))).toBe(true);
    expect(selects("*.web", element("a.shop.web"))).toBe(false);
    expect(selects("**.web", element("a.shop.web"))).toBe(true);
    expect(selects("**.web", element("web"))).toBe(true);
    expect(selects("shop.**", element("shop"))).toBe(true);
    expect(selects("shop.**", element("shop.api.db"))).toBe(true);
    expect(selects("shop.**", element("shopping"))).toBe(false);
    expect(selects("shop-*", element("shop-eu"))).toBe(true);
    expect(selects("**", element("any.thing"))).toBe(true);
    expect(selects("kind:database", element("shop.db", "database"))).toBe(true);
    expect(selects("kind:database", element("shop.db"))).toBe(false);
    expect(selects("#legacy", element("old", "system", ["legacy"]))).toBe(true);
  });

  it("are `<from> -> <to>`", () => {
    expect(parseRule(" *.web  ->  kind:database ")).toEqual({
      source: "*.web",
      target: "kind:database",
    });
    expect(parseRule("shop.web")).toBeUndefined();
    expect(parseRule("shop.(web) -> db")).toBeUndefined();
    expect(parseRule("a -> b -> c")).toBeUndefined();
  });

  it("find the relations they forbid", () => {
    const model = {
      elements: [
        element("shop.web"),
        element("shop.api"),
        element("shop.db", "database"),
        element("old", "system", ["legacy"]),
      ],
      relations: [
        { id: "shop.web -> shop.api", source: "shop.web", target: "shop.api", title: "calls" },
        { id: "shop.web -> shop.db", source: "shop.web", target: "shop.db", title: null },
        { id: "shop.api -> shop.db", source: "shop.api", target: "shop.db", title: "reads" },
        { id: "shop.api -> old", source: "shop.api", target: "old", title: null },
      ],
    };
    const rules = [
      {
        deny: "*.web -> kind:database",
        source: "*.web",
        target: "kind:database",
        because: "via the API",
      },
      { deny: "** -> #legacy", source: "**", target: "#legacy", because: "it goes away" },
    ];
    expect(ruleBreaches(rules, model)).toEqual([
      {
        rule: "*.web -> kind:database",
        because: "via the API",
        relation: "shop.web -> shop.db",
        title: null,
      },
      { rule: "** -> #legacy", because: "it goes away", relation: "shop.api -> old", title: null },
    ]);
  });

  it("are checked in factory.yaml", () => {
    const yaml = (rules: string) =>
      `version: 1\nmodels: { default: a/b }\narchitecture:\n  rules:\n${rules}\nstages:\n  impl: { agent: developer }\n`;
    const ok = parseFactoryYaml(
      yaml('    - { deny: "*.web -> kind:database", because: via the API }'),
    );
    expect(ok.ok && ok.config.architecture).toEqual({
      rules: [
        {
          deny: "*.web -> kind:database",
          source: "*.web",
          target: "kind:database",
          because: "via the API",
        },
      ],
    });
    const bad = parseFactoryYaml(yaml("    - { deny: web, because: no }\n    - { deny: a -> b }"));
    expect(bad.ok ? [] : bad.errors.map(({ path, message }) => `${path}: ${message}`)).toEqual([
      "architecture.rules.0.deny: must be `<from> -> <to>`, each an element's name with `*` and `**`, `kind:<kind>` or `#<tag>`",
      "architecture.rules.1.because: Invalid input: expected string, received undefined",
    ]);
  });
});
