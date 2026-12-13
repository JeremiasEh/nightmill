import type { ModelUsage } from "@nightmill/sdk";

/** What a model costs, in US dollars per million tokens. */
export interface ModelPrice {
  input: number;
  output: number;
  /** Default: `input`. */
  cacheRead?: number | undefined;
  /** Default: `input`. */
  cacheWrite?: number | undefined;
  /** Into a cache that is kept longer. Default: `cacheWrite`. */
  cacheWriteLong?: number | undefined;
}

/** By model, such as `anthropic/claude-opus-5-5`. */
export type Prices = Readonly<Record<string, ModelPrice>>;

/** Providers may answer with a dated version of the model that was asked for. */
export const priceOf = (prices: Prices, model: string): ModelPrice | undefined =>
  prices[model] ?? prices[model.replace(/-\d{8}$/, "")];

/** What the tokens cost, and the models without a price, which are left out. */
export function costOf(
  prices: Prices,
  usage: readonly ModelUsage[],
): { microUsd: number; unpriced: string[] } {
  let microUsd = 0;
  const unpriced: string[] = [];
  for (const used of usage) {
    const price = priceOf(prices, used.model);
    if (price === undefined) {
      unpriced.push(used.model);
      continue;
    }
    const { input, output, cacheRead = input, cacheWrite = input } = price;
    const { cacheWriteLong = cacheWrite } = price;
    // Dollars per million tokens are micro-dollars per token.
    microUsd +=
      used.inputTokens * input +
      used.outputTokens * output +
      used.cacheReadTokens * cacheRead +
      used.cacheWriteTokens * cacheWrite +
      used.cacheWriteLongTokens * cacheWriteLong;
  }
  return { microUsd: Math.round(microUsd), unpriced };
}
