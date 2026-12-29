import { StringDecoder } from "node:string_decoder";
import type { ModelUsage, UsageMeter } from "@nightmill/sdk";

/** Enough for any answer; what is longer is passed on, but not read. */
const MAX_TEXT = 16 * 1024 * 1024;

type Json = Record<string, unknown>;
const object = (value: unknown): Json | undefined =>
  typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Json)
    : undefined;
const count = (value: unknown): number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : 0;

function parse(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

/**
 * The tokens of `usageMetadata`: the prompt counts what was read from the
 * cache too, and thinking is counted apart from the answer, at its price.
 */
export function geminiUsage(model: string, metadata: Json): ModelUsage {
  const prompt = count(metadata.promptTokenCount) + count(metadata.toolUsePromptTokenCount);
  const cached = Math.min(prompt, count(metadata.cachedContentTokenCount));
  return {
    model,
    inputTokens: prompt - cached,
    outputTokens: count(metadata.candidatesTokenCount) + count(metadata.thoughtsTokenCount),
    cacheReadTokens: cached,
    cacheWriteTokens: 0,
    cacheWriteLongTokens: 0,
  };
}

/**
 * Reads the token counts from an answer of Gemini's own API
 * (`generateContent`, `streamGenerateContent`): one object, an array of them,
 * or a stream of server-sent events. Each part carries the counts so far; the
 * last one counts. The model is the one the path names.
 */
export class GeminiMeter implements UsageMeter {
  readonly #decoder = new StringDecoder("utf8");
  readonly #streamed: boolean;
  #text = "";
  #tooLong = false;
  #usage: ModelUsage | undefined;

  constructor(
    contentType: string,
    readonly model: string,
  ) {
    this.#streamed = contentType.startsWith("text/event-stream");
  }

  write(chunk: Buffer): void {
    if (this.#tooLong) return;
    this.#text += this.#decoder.write(chunk);
    if (this.#streamed) {
      const lines = this.#text.split("\n");
      this.#text = lines.pop() as string;
      for (const line of lines) {
        if (line.startsWith("data:")) this.#part(parse(line.slice("data:".length)));
      }
    }
    if (this.#text.length > MAX_TEXT) {
      this.#tooLong = true;
      this.#text = "";
    }
  }

  usage(): ModelUsage | undefined {
    if (!this.#streamed && this.#text !== "") {
      const answer = parse(this.#text);
      for (const part of Array.isArray(answer) ? answer : [answer]) this.#part(part);
      this.#text = "";
    }
    return this.#usage;
  }

  #part(part: unknown): void {
    const metadata = object(object(part)?.usageMetadata);
    if (metadata !== undefined) this.#usage = geminiUsage(this.model, metadata);
  }
}
