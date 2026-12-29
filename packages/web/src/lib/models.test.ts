import { describe, expect, it } from "vitest";
import { allowedModels, knownModels, readyProviders } from "./models.js";

const PRICED = ["claude-opus-5-5", "claude-sonnet-4-5", "gpt-5.6", "gpt-5.6-luna"];

describe("the models known for a provider", () => {
  it("takes Claude's and OpenAI's from the price list, for their kind", () => {
    expect(knownModels("anthropic", PRICED)).toEqual(
      expect.arrayContaining(["claude-opus-5-5", "claude-sonnet-4-5", "claude-haiku-5-5"]),
    );
    expect(knownModels("openai", PRICED)).toEqual(["gpt-5.6", "gpt-5.6-luna"]);
    expect(knownModels("custom", PRICED)).toEqual([]);
  });

  it("names Claude's current models as Bedrock and Vertex AI do", () => {
    const bedrock = knownModels("bedrock", PRICED, "eu-central-1");
    expect(bedrock).toContain("eu.anthropic.claude-opus-5-5-v1:0");
    expect(bedrock.some((model) => model.includes("sonnet-4-5"))).toBe(false);
    expect(knownModels("bedrock", PRICED, "us-east-1")[0]).toMatch(/^us\.anthropic\./);
    expect(knownModels("vertex", PRICED)).toContain("claude-opus-5-5");
  });

  it("offers Gemini on Vertex AI with its publisher, as runs name it", () => {
    const vertex = knownModels("vertex", [...PRICED, "gemini-helium", "gemini-2.5-pro"]);
    expect(vertex).toEqual(
      expect.arrayContaining(["google/gemini-helium", "google/gemini-2.5-pro"]),
    );
    expect(knownModels("anthropic", ["gemini-helium"])).not.toContain("google/gemini-helium");
  });

  it("knows the kind of a provider set up in the proxy's file by its name", () => {
    const view = {
      credentials: {
        anthropic: { name: "anthropic_api_key", source: "file" as const },
        ollama: { name: "ollama_key", source: "file" as const },
        openai: { name: "openai_api_key", source: "missing" as const },
      },
    };
    expect(readyProviders(view)).toEqual([
      { name: "anthropic", kind: "anthropic" },
      { name: "ollama", kind: "custom" },
    ]);
  });
});

describe("the models one may choose", () => {
  const catalog = [
    { name: "anthropic", kind: "anthropic" as const, models: ["anthropic/claude-opus-5-5"] },
    { name: "openai", kind: "openai" as const, models: ["openai/gpt-5.6", "openai/gpt-5.6-luna"] },
  ];

  it("are all known ones without a limit", () => {
    expect(allowedModels(catalog, [[]])).toEqual([
      "anthropic/claude-opus-5-5",
      "openai/gpt-5.6",
      "openai/gpt-5.6-luna",
    ]);
  });

  it("are those each list allows, patterns and models it names included", () => {
    expect(allowedModels(catalog, [["openai/*", "ollama/qwen3"]])).toEqual([
      "openai/gpt-5.6",
      "openai/gpt-5.6-luna",
      "ollama/qwen3",
    ]);
    expect(allowedModels(catalog, [["openai/*"], ["openai/gpt-5.6-luna"]])).toEqual([
      "openai/gpt-5.6-luna",
    ]);
  });
});
