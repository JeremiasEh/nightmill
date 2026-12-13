import { describe, expect, it } from "vitest";
import { costOf } from "./prices.js";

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
    expect(costOf(prices, [used("a/opus")])).toEqual({ microUsd, unpriced: [] });
    expect(costOf(prices, [used("a/opus-20261101"), used("b/opus")])).toEqual({
      microUsd,
      unpriced: ["b/opus"],
    });
  });

  it("takes the input price for a cache without its own", () => {
    const prices = { "a/m": { input: 1, output: 2 } };
    expect(costOf(prices, [used("a/m")]).microUsd).toBe(11_500 + 200);
  });
});
