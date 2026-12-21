import type { ModelUsage } from "@nightmill/sdk";
import { DEFAULT_PRICE, LIST_PRICES, listName } from "./price-list.js";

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

/**
 * Set by the administrators, by model, such as `anthropic/claude-opus-5-5`,
 * or for all that begin so, such as `ollama/*`; `*\/*` is the default.
 */
export type Prices = Readonly<Record<string, ModelPrice>>;

/** Where a price comes from: set for the model, for a pattern, the list price, or the default. */
export type PriceSource = "set" | "pattern" | "list" | "default";

export interface FoundPrice {
  price: ModelPrice;
  source: PriceSource;
  /** The pattern, or where the list price is from. */
  from: string;
}

const DEFAULT_KEY = "*/*";

/** What `model`, as `<provider>/<model>`, costs: always a price, at worst the default. */
export function priceOf(prices: Prices, model: string): FoundPrice {
  // Providers may answer with a dated version of the model that was asked for.
  for (const name of [model, model.replace(/-\d{8}$/, "")]) {
    const set = prices[name];
    if (set !== undefined) return { price: set, source: "set", from: name };
  }
  const pattern = Object.keys(prices)
    .filter((key) => key !== DEFAULT_KEY && key.endsWith("*") && model.startsWith(key.slice(0, -1)))
    .sort((a, b) => b.length - a.length)[0];
  if (pattern !== undefined) {
    return { price: prices[pattern] as ModelPrice, source: "pattern", from: pattern };
  }
  const name = listName(model.slice(model.indexOf("/") + 1));
  const listed = LIST_PRICES[name];
  if (listed !== undefined) {
    const { source, ...price } = listed;
    return { price, source: "list", from: source };
  }
  return defaultPriceOf(prices);
}

/** For models without any other price: the administrators' `*\/*`, else nightmill's. */
export function defaultPriceOf(prices: Prices): FoundPrice {
  const set = prices[DEFAULT_KEY];
  if (set !== undefined) return { price: set, source: "default", from: DEFAULT_KEY };
  const { source, ...price } = DEFAULT_PRICE;
  return { price, source: "default", from: source };
}

/** What the tokens cost, and the models only the default price counts: an estimate. */
export function costOf(
  prices: Prices,
  usage: readonly ModelUsage[],
): { microUsd: number; estimated: string[] } {
  let microUsd = 0;
  const estimated: string[] = [];
  for (const used of usage) {
    const { price, source } = priceOf(prices, used.model);
    if (source === "default" && !estimated.includes(used.model)) estimated.push(used.model);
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
  return { microUsd: Math.round(microUsd), estimated };
}
