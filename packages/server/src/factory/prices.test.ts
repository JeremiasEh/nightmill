import { describe, expect, it } from "vitest";
import { DEFAULT_PRICE, LIST_PRICES, listName } from "./price-list.js";
import { costOf, priceOf } from "./prices.js";

const used = (model: string) => ({
  model,
  inputTokens: 1000,
  outputTokens: 100,
  cacheReadTokens: 10_000,
  cacheWriteTokens: 200,
  cacheWriteLongTokens: 300,
});

describe("costOf", () => {
  it("prices each kind of token", () => {
    const prices = {
      "a/opus": { input: 4, output: 20, cacheRead: 0.2, cacheWrite: 5, cacheWriteLong: 8 },
    };
    const microUsd = 4000 + 2000 + 2000 + 1000 + 2400;
    expect(costOf(prices, [used("a/opus")])).toEqual({ microUsd, estimated: [] });
    // Without a price: the default, and said to be an estimate.
    const unknown = costOf(prices, [used("a/opus-20261101"), used("b/opus")]);
    expect(unknown.estimated).toEqual(["b/opus"]);
    expect(unknown.microUsd).toBe(microUsd + 10_000 + 5_000 + 10_000 + 2_500 + 6_000);
  });

  it("takes the input price for a cache without its own", () => {
    const prices = { "a/m": { input: 1, output: 2 } };
    expect(costOf(prices, [used("a/m")]).microUsd).toBe(11_500 + 200);
  });
});

describe("priceOf", () => {
  const prices = {
    "anthropic/claude-opus-5-5": { input: 3, output: 15 },
    "ollama/*": { input: 0, output: 0 },
    "ollama/big-*": { input: 1, output: 1 },
    "*/*": { input: 20, output: 100 },
  };

  it("takes the administrators' price, then a pattern, the list price and the default", () => {
    expect(priceOf(prices, "anthropic/claude-opus-5-5")).toMatchObject({ source: "set" });
    expect(priceOf(prices, "ollama/qwen3")).toMatchObject({ source: "pattern", from: "ollama/*" });
    expect(priceOf(prices, "ollama/big-one").price).toEqual({ input: 1, output: 1 });
    // The same model through any provider: its list price.
    expect(priceOf(prices, "claude/claude-haiku-5-5")).toMatchObject({
      source: "list",
      price: { input: 0.1, output: 0.5 },
    });
    expect(priceOf(prices, "openai/gpt-5.1-codex").price).toMatchObject({
      input: 1.25,
      output: 10,
    });
    expect(priceOf(prices, "x/unknown")).toMatchObject({ source: "default", price: { input: 20 } });
    const { source, ...price } = DEFAULT_PRICE;
    expect(priceOf({}, "x/unknown")).toEqual({ source: "default", price, from: source });
  });

  it("knows a model by its list name on Bedrock and Vertex", () => {
    expect(listName("eu.anthropic.claude-opus-5-5-v1:0")).toBe("claude-opus-5-5");
    expect(listName("claude-opus-5-5@20261101")).toBe("claude-opus-5-5");
    expect(listName("gpt-5.1-2025-11-13")).toBe("gpt-5.1");
    expect(priceOf({}, "bedrock/eu.anthropic.claude-sonnet-5-5-v1:0").source).toBe("list");
  });

  it("knows Gemini as Vertex AI names it, with its publisher", () => {
    expect(listName("google/gemini-helium")).toBe("gemini-helium");
    expect(listName("google/gemini-3.1-pro-preview")).toBe("gemini-3.1-pro");
    expect(listName("gemini-2.5-flash-preview-09-2025")).toBe("gemini-2.5-flash");
    expect(listName("gemini-2.5-flash-001")).toBe("gemini-2.5-flash");
    expect(priceOf({}, "vertex/google/gemini-helium")).toMatchObject({
      source: "list",
      price: { input: 1.5, cacheRead: 0.075, output: 7.5 },
    });
    // Another publisher on Vertex AI has no list price here.
    expect(priceOf({}, "vertex/meta/llama-4-maverick").source).toBe("default");
  });

  it("keeps the default above nearly all list prices", () => {
    const below = Object.entries(LIST_PRICES).filter(
      ([, price]) => price.output <= DEFAULT_PRICE.output,
    );
    expect(below.length / Object.keys(LIST_PRICES).length).toBeGreaterThan(0.85);
  });
});
