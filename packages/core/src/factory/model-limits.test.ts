import { describe, expect, it } from "vitest";
import { modelAllowed, modelWithin } from "./model-limits.js";
import { parseFactoryYaml } from "./parse.js";

const company = { default: "openai/gpt-a", fast: "openai/gpt-mini" };

describe("the company's models", () => {
  it("are the project's unless it sets its own", () => {
    const plain = parseFactoryYaml("version: 1\nstages:\n  build: { agent: developer }\n", {
      models: company,
    });
    expect(plain.ok && plain.config.stages[0]).toMatchObject({ model: "openai/gpt-a" });

    const own = parseFactoryYaml(
      "version: 1\nmodels: { default: anthropic/claude-opus-5-5 }\nstages:\n  build: { agent: developer }\n  check: { agent: developer, model: fast }\n",
      { models: company },
    );
    expect(own.ok && own.config.stages.map((stage) => "model" in stage && stage.model)).toEqual([
      "anthropic/claude-opus-5-5",
      "openai/gpt-mini",
    ]);
    // Without them, as before: a model is needed.
    expect(parseFactoryYaml("version: 1\nstages:\n  build: { agent: developer }\n").ok).toBe(false);
  });

  it("limit what a project uses: outside them, its default, and a note", () => {
    const text =
      "version: 1\nmodels: { default: openai/gpt-a }\nrisk: { assess: { model: anthropic/claude-haiku-5-5 } }\nstages:\n  build: { agent: developer, model: anthropic/claude-fable-5-2, agentReview: { model: openai/gpt-a } }\n";
    const result = parseFactoryYaml(text, { modelLimits: { allowed: [["openai/*"]] } });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.config.stages[0]).toMatchObject({
      model: "openai/gpt-a",
      agentReview: { model: "openai/gpt-a" },
    });
    expect(result.config.risk?.assess?.model).toBe("openai/gpt-a");
    expect(result.config.limited).toEqual([
      "stages.build.model: anthropic/claude-fable-5-2 is not allowed here; uses openai/gpt-a",
      "risk.assess.model: anthropic/claude-haiku-5-5 is not allowed here; uses openai/gpt-a",
    ]);
  });

  it("refuse a project whose default is not allowed either", () => {
    const result = parseFactoryYaml(
      "version: 1\nmodels: { default: anthropic/claude-opus-5-5 }\nstages:\n  build: { agent: developer }\n",
      { modelLimits: { allowed: [["openai/gpt-a", "ollama/*"], []] } },
    );
    expect(result).toEqual({
      ok: false,
      errors: [
        {
          path: "stages.build.model",
          message:
            "anthropic/claude-opus-5-5 is not allowed for this project; allowed: openai/gpt-a, ollama/*",
        },
      ],
    });
  });

  it("match exactly, or by what a pattern begins with", () => {
    expect(modelAllowed("openai/gpt-a", [])).toBe(true);
    expect(modelAllowed("openai/gpt-a", ["openai/*"])).toBe(true);
    expect(modelAllowed("openai/gpt-a", ["openai/gpt-a"])).toBe(true);
    expect(modelAllowed("openai/gpt-ab", ["openai/gpt-a"])).toBe(false);
    expect(modelAllowed("anthropic/claude-opus-5-5", ["anthropic/claude-haiku-*"])).toBe(false);
    // In each list: a group that allows less narrows the company's.
    expect(modelWithin("openai/gpt-a", [["openai/*"], ["openai/gpt-a"]])).toBe(true);
    expect(modelWithin("openai/gpt-b", [["openai/*"], ["openai/gpt-a"]])).toBe(false);
  });
});
