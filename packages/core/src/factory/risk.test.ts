import { describe, expect, it } from "vitest";
import { riskRules } from "./config.js";
import { parseFactoryYaml } from "./parse.js";
import { assessRisk, atMost, type ChangedFile, DEFAULT_RISK, rateRisk } from "./risk.js";
import { RiskInput } from "./schema.js";

const file = (path: string, extra: Partial<ChangedFile> = {}): ChangedFile => ({
  path,
  added: 5,
  deleted: 0,
  ...extra,
});
const texts = (files: ChangedFile[], rules = DEFAULT_RISK) =>
  assessRisk(files, rules).reasons.map(({ text }) => text);

describe("assessRisk", () => {
  it("finds a small change with tests, or only documentation, harmless", () => {
    expect(assessRisk([file("src/cart.ts"), file("src/cart.test.ts")])).toEqual({
      level: "low",
      reasons: [],
    });
    expect(assessRisk([file("README.md"), file("docs/login.md")]).level).toBe("low");
    expect(assessRisk([]).level).toBe("low");
  });

  it.each([
    ["db/migrations/0007_orders.sql", "high", "changes the database's structure"],
    [".github/workflows/ci.yml", "high", "changes what runs in CI"],
    ["src/auth/session.ts", "high", "touches login, permissions or secrets"],
    [".env.example", "high", "touches login, permissions or secrets"],
    ["factory.yaml", "high", "changes the instructions of agents"],
    [".nightmill/tasks/repair.md", "high", "changes the instructions of agents"],
    ["CLAUDE.md", "high", "changes the instructions of agents"],
    ["package.json", "medium", "changes dependencies"],
    ["Dockerfile", "medium", "changes how it is built or run"],
  ])("rates %s as %s", (path, level, text) => {
    const risk = assessRisk([file(path), file("src/a.test.ts")]);
    expect(risk.level).toBe(level);
    expect(risk.reasons).toContainEqual(expect.objectContaining({ level, text, paths: [path] }));
  });

  it("is not fooled by names that only look alike", () => {
    const names = ["src/author.ts", "src/tokenizer.ts", ".nightmill/tickets/0001-a.md"];
    expect(assessRisk([...names.map((name) => file(name)), file("src/a.test.ts")]).level).toBe(
      "low",
    );
  });

  it("looks at where a moved file was", () => {
    expect(texts([file("src/misc.txt", { from: "src/auth/key.txt" })])).toEqual([
      "touches login, permissions or secrets",
    ]);
    expect(texts([file("docs/cart.ts", { from: "src/cart.ts" })])).toEqual([
      "changes code, but no tests",
    ]);
  });

  it("notices missing, shrinking and deleted tests", () => {
    expect(texts([file("src/cart.ts")])).toEqual(["changes code, but no tests"]);
    expect(texts([file("test/cart.py", { added: 1, deleted: 9 })])).toEqual(["takes tests away"]);
    expect(texts([file("src/a.ts"), file("src/a.test.ts", { added: 0, removed: true })])).toEqual([
      "takes tests away",
      "changes code, but no tests",
    ]);
  });

  it("counts the lines of what matters", () => {
    const big = { added: 200, deleted: 101 };
    expect(texts([file("src/a.css", big)])).toEqual(["is large: 301 changed lines"]);
    expect(texts([file("docs/a.css", big), file("src/a.test.ts", big)])).toEqual([]);
    expect(texts([file("src/a.css", big)], { ...DEFAULT_RISK, maxLines: 301 })).toEqual([]);
  });

  it("puts critical above harmless, and the most serious reason first", () => {
    const rules = { ...DEFAULT_RISK, critical: ["docs/legal/**"], harmless: ["docs/**"] };
    const risk = assessRisk([file("src/a.ts"), file("docs/legal/terms.md")], rules);
    expect(risk).toEqual({
      level: "high",
      reasons: [
        {
          level: "high",
          text: "is critical in this project",
          paths: ["docs/legal/terms.md"],
          fixed: true,
        },
        { level: "medium", overall: true, text: "changes code, but no tests", paths: ["src/a.ts"] },
      ],
    });
  });

  it("compares levels", () => {
    expect(atMost("low", "low")).toBe(true);
    expect(atMost("high", "medium")).toBe(false);
  });
});

describe("rateRisk", () => {
  it("takes the agent's word, except where the rules are fixed", () => {
    const rate = (path: string, level: "low" | "high") =>
      rateRisk(assessRisk([file(path)]), { level, summary: "Because." });
    expect(rate("src/auth/text.ts", "low")).toMatchObject({
      level: "low",
      rated: { level: "low", summary: "Because." },
    });
    expect(rate("src/auth/text.ts", "low").reasons).not.toHaveLength(0);
    expect(rate("README.md", "high").level).toBe("high");
    for (const path of ["factory.yaml", "CLAUDE.md", ".github/workflows/ci.yml"]) {
      expect(rate(path, "low").level).toBe("high");
    }
  });
});

describe("labels of tickets", () => {
  const rules = {
    ...DEFAULT_RISK,
    labels: { security: "high" as const, hotfix: "medium" as const },
  };

  it("make the risk at least what they say, whatever an agent rates", () => {
    const docs = [file("docs/readme.md")];
    expect(assessRisk(docs, rules, ["Security", "ui"])).toMatchObject({
      level: "high",
      reasons: [{ text: 'is for a ticket labelled "security"', paths: [], fixed: true }],
    });
    expect(assessRisk(docs, rules, ["hotfix"]).level).toBe("medium");
    expect(assessRisk(docs, rules, ["ui"]).level).toBe("low");
    expect(assessRisk(docs, rules).level).toBe("low");
    // Not a key of every object.
    expect(assessRisk(docs, rules, ["constructor", "__proto__"]).level).toBe("low");
    const rated = rateRisk(assessRisk(docs, rules, ["security"]), {
      level: "low",
      summary: "Fine.",
    });
    expect(rated.level).toBe("high");
  });

  it("never lower it", () => {
    expect(assessRisk([file("migrations/1.sql")], rules, ["hotfix"]).level).toBe("high");
  });

  it("add up from the company and the project, the stricter first", () => {
    const company = RiskInput.parse({ labels: { Security: "high", hotfix: "medium" } });
    const result = parseFactoryYaml(
      "version: 1\nrisk: { labels: { security: medium, hotfix: high, ux: medium } }\nstages: { x: { gate: manual } }\n",
      { risk: company },
    );
    if (!result.ok) throw new Error(JSON.stringify(result.errors));
    expect(result.config.risk?.labels).toEqual({ security: "high", hotfix: "high", ux: "medium" });
    expect(
      parseFactoryYaml(
        "version: 1\nrisk: { labels: { x: low } }\nstages: { x: { gate: manual } }\n",
      ).ok,
    ).toBe(false);
  });
});

describe("risk in factory.yaml", () => {
  const parse = (risk: string) =>
    parseFactoryYaml(`version: 1\nrisk: ${risk}\nstages: { check: { gate: manual } }\n`);

  it("has defaults for what is left out", () => {
    expect(parse("{}")).toMatchObject({ ok: true, config: { risk: DEFAULT_RISK } });
    expect(parse("{ autoApprove: medium, harmless: [] }")).toMatchObject({
      ok: true,
      config: { risk: { autoApprove: "medium", harmless: [], maxLines: 300 } },
    });
  });

  it("counts the project's own prompts and principles as instructions", () => {
    const result = parseFactoryYaml(`
version: 1
models: { default: a/b }
principles: ["repo://docs/principles/*.md"]
stages: { build: { agent: dev, prompt: "repo://prompts/build.md" } }
`);
    if (!result.ok) throw new Error("invalid");
    const level = (path: string) => assessRisk([file(path)], riskRules(result.config)).level;
    expect(level("docs/principles/code.md")).toBe("high");
    expect(level("prompts/build.md")).toBe("high");
    expect(level("docs/usage.md")).toBe("low");
  });

  it("takes the company's settings where the project says nothing", () => {
    const company = RiskInput.parse({
      assess: { model: "a/small" },
      autoApprove: "medium",
      autoMerge: true,
      critical: ["legal/**"],
    });
    const risk = (project: string) => {
      const text = `version: 1\nmodels: { tiny: a/tiny }\n${project}\nstages: { x: { gate: manual } }\n`;
      const result = parseFactoryYaml(text, { risk: company });
      if (!result.ok) throw new Error(JSON.stringify(result.errors));
      return result.config.risk;
    };
    expect(risk("")).toMatchObject({
      assess: { model: "a/small" },
      autoApprove: "medium",
      autoMerge: true,
      requireChecks: true,
      critical: ["legal/**"],
    });
    const own = risk("risk: { assess: { model: tiny }, autoApprove: none, critical: [pay/**] }");
    expect(own).toMatchObject({
      assess: { model: "a/tiny" },
      autoApprove: "none",
      autoMerge: true,
      critical: ["legal/**", "pay/**"],
    });
    expect(risk("risk: { assess: rules }")).not.toHaveProperty("assess");
  });

  it("refuses what cannot work", () => {
    const errors = (text: string) => {
      const result = parseFactoryYaml(`version: 1\nmodels: { default: a/b }\n${text}`);
      return result.ok ? [] : result.errors.map(({ path }) => path);
    };
    const stage = "stages: { x: { agent: dev } }";
    expect(errors(`risk: { assess: { model: ghost } }\n${stage}`)).toEqual(["risk.assess.model"]);
    const auto = "stages: { x: { agent: dev, gate: auto, autoApprove: false } }";
    expect(errors(auto)).toEqual(["stages.x.autoApprove"]);
    expect(errors("stages: { x: { gate: manual, autoApprove: false } }")).toEqual([
      "stages.x.autoApprove",
    ]);
  });

  it("never lets changes of high risk pass by themselves", () => {
    expect(parse("{ autoApprove: high }").ok).toBe(false);
    expect(parse("{ critical: [/etc/x] }").ok).toBe(false);
  });
});
