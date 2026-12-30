import { describe, expect, it } from "vitest";
import {
  isProviderFailure,
  modelAllowed,
  modelWithin,
  nextModel,
  withProviderHint,
} from "./model-limits.js";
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

  it("give a stage its agent's model where it names none, before the default", () => {
    const text = [
      "version: 1",
      "stages:",
      "  story: { agent: analyst }",
      "  build: { agent: developer, agentReview: { agent: reviewer } }",
      "  check: { agent: reviewer, model: openai/gpt-a, agentReview: true }",
      "tasks:",
      "  nightly: { agent: reviewer, prompt: repo://prompts/nightly.md, on: { schedule: '0 3 * * *' } }",
    ].join("\n");
    const result = parseFactoryYaml(text, {
      models: company,
      agentModels: { developer: "anthropic/claude-opus-5-5", reviewer: "fast" },
    });
    expect(result.ok ? [] : result.errors).toEqual([]);
    if (!result.ok) return;
    expect(result.config.stages.map((stage) => "model" in stage && stage.model)).toEqual([
      "openai/gpt-a", // the analyst has no model: the default
      "anthropic/claude-opus-5-5",
      "openai/gpt-a", // the stage's own comes first
    ]);
    // A review by another agent: that agent's model, by the company's alias.
    expect(result.config.stages[1]).toMatchObject({ agentReview: { model: "openai/gpt-mini" } });
    expect(result.config.stages[2]).toMatchObject({ agentReview: { model: "openai/gpt-a" } });
    expect(result.config.tasks?.[0]?.stage).toMatchObject({ model: "openai/gpt-mini" });
    // Not allowed for the project: its default instead, with a note, as for any stage.
    const limited = parseFactoryYaml("version: 1\nstages:\n  build: { agent: developer }\n", {
      models: company,
      agentModels: { developer: "anthropic/claude-opus-5-5" },
      modelLimits: { allowed: [["openai/*"]] },
    });
    expect(limited.ok && limited.config.stages[0]).toMatchObject({ model: "openai/gpt-a" });
  });

  it("give the risk rating its agent's model, the project's or the company's", () => {
    const rated = (risk: string, companyRisk?: { assess: { agent: string } }) => {
      const result = parseFactoryYaml(
        `version: 1\n${risk}stages:\n  build: { agent: developer }\n`,
        {
          models: company,
          agentModels: { reviewer: "fast" },
          ...(companyRisk && { risk: companyRisk }),
        },
      );
      return result.ok ? result.config.risk?.assess : result.errors;
    };
    // By its agent's alias, as the company has it.
    expect(rated("risk: { assess: { agent: reviewer } }\n")).toEqual({
      agent: "reviewer",
      model: "openai/gpt-mini",
    });
    // Its own model comes first.
    expect(rated("risk: { assess: { agent: reviewer, model: openai/gpt-a } }\n")).toEqual({
      agent: "reviewer",
      model: "openai/gpt-a",
    });
    // An agent without a model: the stage's, as before.
    expect(rated("risk: { assess: { agent: developer } }\n")).toEqual({ agent: "developer" });
    // The company's risk rating, too.
    expect(rated("", { assess: { agent: "reviewer" } })).toEqual({
      agent: "reviewer",
      model: "openai/gpt-mini",
    });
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

describe("model failover", () => {
  it("tells a provider's failure from the agent's own", () => {
    for (const reason of [
      'API Error: 529 {"type":"error","error":{"type":"overloaded_error"}}',
      "429 Too Many Requests",
      "API Error: 500 Internal Server Error",
      "upstream 502",
      "rate_limit_error: Number of request tokens has exceeded your rate limit",
      "upstream: 503 Service Unavailable",
      "the provider's quota exceeded",
      "Rate limit reached for requests",
      "RESOURCE_EXHAUSTED: quota",
    ]) {
      expect(isProviderFailure(reason), reason).toBe(true);
    }
    for (const reason of [
      "the tests failed",
      "timeout",
      "the agent exited with code 1",
      "out-of-memory",
      "src/limits.ts: expected 4290 lines",
      "expected 500 to be 200",
      "the handler returned 503 instead of 200",
      "Added rate limiting to the login, but the tests fail",
      "the parser is overloaded with cases",
    ]) {
      expect(isProviderFailure(reason), reason).toBe(false);
    }
  });

  it("goes on with the next fallback the project may use", () => {
    const fallbacks = ["bedrock/opus", "vertex/opus"];
    const any = () => true;
    expect(nextModel("anthropic/opus", "anthropic/opus", fallbacks, any)).toBe("bedrock/opus");
    expect(nextModel("anthropic/opus", "bedrock/opus", fallbacks, any)).toBe("vertex/opus");
    expect(nextModel("anthropic/opus", "vertex/opus", fallbacks, any)).toBeUndefined();
    const noBedrock = (model: string) => !model.startsWith("bedrock/");
    expect(nextModel("anthropic/opus", "anthropic/opus", fallbacks, noBedrock)).toBe("vertex/opus");
  });
});

describe("withProviderHint", () => {
  // As Vertex AI answered on 2026-12-28, for a model only on global.
  const notFound = (region: string, publisher: string, model: string) =>
    `API error 404: Publisher model \`projects/523354833057/locations/${region}/publishers/${publisher}/models/${model}\` was not found or your project does not have access to it. Ensure you are using a valid model name.`;

  it("says what to do when Vertex AI does not offer a model where it was asked", () => {
    const reason = withProviderHint(notFound("europe-west1", "google", "gemini-helium"));
    expect(reason).toContain(
      "nightmill: Vertex AI does not let this project use google/gemini-helium in europe-west1.",
    );
    expect(reason).toContain("only on global");
    expect(reason.startsWith("API error 404: Publisher model")).toBe(true);
    const claude = withProviderHint(notFound("global", "anthropic", "claude-sonnet-4-6"));
    expect(claude).toContain("anthropic/claude-sonnet-4-6 in global. Enable it");
    expect(claude).not.toContain("only on global");
  });

  it("leaves every other reason as it is", () => {
    for (const reason of ["API error 404: not found", "tests failed", ""]) {
      expect(withProviderHint(reason)).toBe(reason);
    }
  });
});
