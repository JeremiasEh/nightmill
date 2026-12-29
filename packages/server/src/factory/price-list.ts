import type { ModelPrice } from "./prices.js";

/**
 * What models cost by list price, in US dollars per million tokens, by the
 * model's name without its provider: the same model costs the same whichever
 * provider name it goes through. An administrator's prices come first.
 */
export interface ListPrice extends ModelPrice {
  /** Where the price is from. */
  source: string;
}

const ANTHROPIC = "Anthropic's pricing page (platform.claude.com), 2026-12-21";
/** OpenAI's own page refuses automated reads; LiteLLM's list follows it. */
const OPENAI = "LiteLLM's price list, following OpenAI's, 2026-12-21: check it on openai.com";

/** Google's page refuses automated reads too; LiteLLM's list follows it, for Vertex AI. */
const GOOGLE =
  "LiteLLM's price list, following Google's for Vertex AI, 2026-12-29: check it on cloud.google.com";

/** Claude: input, 5-minute cache write, 1-hour cache write, cache hit, output. */
const claude = (
  input: number,
  cacheWrite: number,
  cacheWriteLong: number,
  cacheRead: number,
  output: number,
): ListPrice => ({ input, output, cacheRead, cacheWrite, cacheWriteLong, source: ANTHROPIC });

/** OpenAI: input, cached input, output; writing to its cache costs nothing extra. */
const openai = (input: number, cacheRead: number | undefined, output: number): ListPrice => ({
  input,
  output,
  ...(cacheRead === undefined ? {} : { cacheRead }),
  source: OPENAI,
});

/**
 * Gemini: input, cached input, output; thinking counts as output. Its cache
 * costs storage by the hour, not per token written. Prompts of more than
 * 200,000 tokens cost more on the Pro models; runs rarely send such.
 */
const gemini = (input: number, cacheRead: number, output: number): ListPrice => ({
  input,
  output,
  cacheRead,
  source: GOOGLE,
});

export const LIST_PRICES: Readonly<Record<string, ListPrice>> = {
  "claude-fable-5-2": claude(8, 10, 16, 0.2, 40),
  "claude-mythos-5-2": claude(8, 10, 16, 0.2, 40),
  "claude-fable-5-1": claude(10, 12.5, 20, 0.25, 50),
  "claude-mythos-5-1": claude(10, 12.5, 20, 0.25, 50),
  "claude-fable-5": claude(10, 12.5, 20, 1, 50),
  "claude-mythos-5": claude(10, 12.5, 20, 1, 50),
  "claude-opus-5-5": claude(4, 5, 8, 0.2, 20),
  "claude-opus-5": claude(5, 6.25, 10, 0.5, 25),
  "claude-opus-4-8": claude(5, 6.25, 10, 0.5, 25),
  "claude-opus-4-7": claude(5, 6.25, 10, 0.5, 25),
  "claude-opus-4-6": claude(5, 6.25, 10, 0.5, 25),
  "claude-opus-4-5": claude(5, 6.25, 10, 0.5, 25),
  "claude-opus-4-1": claude(15, 18.75, 30, 1.5, 75),
  "claude-opus-4": claude(15, 18.75, 30, 1.5, 75),
  "claude-sonnet-5-5": claude(2, 2.5, 4, 0.1, 10),
  "claude-sonnet-5": claude(2, 2.5, 4, 0.2, 10),
  "claude-sonnet-4-6": claude(3, 3.75, 6, 0.3, 15),
  "claude-sonnet-4-5": claude(3, 3.75, 6, 0.3, 15),
  "claude-sonnet-4": claude(3, 3.75, 6, 0.3, 15),
  // Prompts of more than 100,000 tokens cost five times as much; runs rarely send such.
  "claude-haiku-5-5": claude(0.1, 0.125, 0.2, 0.01, 0.5),
  "claude-haiku-4-5": claude(1, 1.25, 2, 0.1, 5),

  "gpt-5.6": openai(5, 0.5, 30),
  "gpt-5.6-sol": openai(5, 0.5, 30),
  "gpt-5.6-terra": openai(2, 0.2, 12),
  "gpt-5.6-luna": openai(0.2, 0.02, 1.2),
  "gpt-5.5": openai(5, 0.5, 30),
  "gpt-5.5-pro": openai(30, undefined, 180),
  "gpt-5.4": openai(2.5, 0.25, 15),
  "gpt-5.4-mini": openai(0.75, 0.075, 4.5),
  "gpt-5.4-nano": openai(0.2, 0.02, 1.25),
  "gpt-5.4-pro": openai(30, undefined, 180),
  "gpt-5.3-codex": openai(1.75, 0.175, 14),
  "gpt-5.2": openai(1.75, 0.175, 14),
  "gpt-5.2-codex": openai(1.75, 0.175, 14),
  "gpt-5.2-pro": openai(21, undefined, 168),
  "gpt-5.1": openai(1.25, 0.125, 10),
  "gpt-5.1-codex": openai(1.25, 0.125, 10),
  "gpt-5.1-codex-max": openai(1.25, 0.125, 10),
  "gpt-5.1-codex-mini": openai(0.25, 0.025, 2),
  "gpt-5": openai(1.25, 0.125, 10),
  "gpt-5-codex": openai(1.25, 0.125, 10),
  "gpt-5-mini": openai(0.25, 0.025, 2),
  "gpt-5-nano": openai(0.05, 0.005, 0.4),
  "gpt-5-pro": openai(15, undefined, 120),
  "gpt-4.1": openai(2, 0.5, 8),
  "gpt-4.1-mini": openai(0.4, 0.1, 1.6),
  "gpt-4.1-nano": openai(0.1, 0.025, 0.4),
  o3: openai(2, 0.5, 8),
  "o3-mini": openai(1.1, 0.55, 4.4),
  "o3-pro": openai(20, undefined, 80),
  "o4-mini": openai(1.1, 0.275, 4.4),

  "gemini-helium": gemini(1.5, 0.075, 7.5),
  "gemini-4-argon": gemini(4, 0.2, 20),
  "gemini-4-carbon": gemini(4, 0.2, 20),
  "gemini-4-neon": gemini(3, 0.15, 15),
  "gemini-4-hydrogen": gemini(1.5, 0.075, 7.5),
  "gemini-3.8-flash": gemini(0.75, 0.075, 3.75),
  "gemini-3.7-flash": gemini(0.75, 0.075, 3.75),
  "gemini-3.6-flash": gemini(0.75, 0.075, 3.75),
  "gemini-3.5-flash": gemini(1.5, 0.15, 9),
  "gemini-3.5-flash-lite": gemini(0.3, 0.03, 2.5),
  "gemini-3.1-pro": gemini(2, 0.2, 12),
  "gemini-3.1-flash-lite": gemini(0.25, 0.025, 1.5),
  "gemini-3-pro": gemini(2, 0.2, 12),
  "gemini-3-flash": gemini(0.5, 0.05, 3),
  "gemini-2.5-pro": gemini(1.25, 0.125, 10),
  "gemini-2.5-flash": gemini(0.3, 0.03, 2.5),
  "gemini-2.5-flash-lite": gemini(0.1, 0.01, 0.4),
};

/**
 * For a model without a price: high enough for nearly all models, so that a
 * budget stops in time rather than too late. Shown as an estimate.
 */
export const DEFAULT_PRICE: ListPrice = {
  input: 10,
  output: 50,
  cacheRead: 1,
  cacheWrite: 12.5,
  cacheWriteLong: 20,
  source: "nightmill's default for models without a known price",
};

/**
 * The model's name as list prices know it: without a date, a version suffix,
 * or Bedrock's region and vendor, such as `eu.anthropic.claude-opus-5-5-v1:0`
 * or Vertex's `claude-opus-5-5@20261101`, `google/gemini-3.1-pro-preview` and
 * `gemini-2.5-flash-001`.
 */
export function listName(model: string): string {
  return model
    .replace(/^google\//, "")
    .replace(/^(gemini-.+?)-(?:preview(?:-\d{2}-\d{4})?|\d{3})$/, "$1")
    .replace(/^(?:us|eu|apac|jp|au|global)\./, "")
    .replace(/^(?:anthropic|openai)\./, "")
    .replace(/@\d+$/, "")
    .replace(/-v\d+(?::\d+)?$/, "")
    .replace(/-\d{8}$/, "")
    .replace(/-\d{4}-\d{2}-\d{2}$/, "");
}
