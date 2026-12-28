import { StringDecoder } from "node:string_decoder";
import type { ModelUsage, UsageMeter } from "@nightmill/sdk";

/** Enough for any answer; what is longer is passed on, but not read. */
const MAX_TEXT = 16 * 1024 * 1024;
/** Roughly, for text whose token count never arrived. */
const CHARACTERS_PER_TOKEN = 4;

type Json = Record<string, unknown>;
const object = (value: unknown): Json | undefined =>
  typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Json)
    : undefined;
const count = (value: unknown): number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : 0;

function parse(text: string): Json | undefined {
  try {
    return object(JSON.parse(text));
  } catch {
    return undefined;
  }
}

/**
 * The tokens of an answer of an OpenAI-compatible API: Chat Completions
 * (`prompt_tokens`) or Responses (`input_tokens`), cached input apart.
 */
function readUsage(model: string, usage: Json): ModelUsage {
  const input = count(usage.prompt_tokens ?? usage.input_tokens);
  const details = object(usage.prompt_tokens_details ?? usage.input_tokens_details) ?? {};
  const cached = Math.min(input, count(details.cached_tokens));
  // OpenAI counts thinking in the output; Gemini on Vertex AI apart, in the total only.
  const output = count(usage.completion_tokens ?? usage.output_tokens);
  const total = count(usage.total_tokens);
  return {
    model,
    inputTokens: input - cached,
    outputTokens: Math.max(output, total - input),
    cacheReadTokens: cached,
    cacheWriteTokens: 0,
    cacheWriteLongTokens: 0,
  };
}

/**
 * Reads the token counts from an answer of an OpenAI-compatible API, streamed
 * or not. A stream has them in its last chunk, if the client asked for them
 * (`stream_options.include_usage`) or the server sends them anyway. Without
 * them, the output is estimated from the text that came, and the input is
 * not known.
 */
export class OpenAiMeter implements UsageMeter {
  readonly #decoder = new StringDecoder("utf8");
  readonly #streamed: boolean;
  #text = "";
  #tooLong = false;
  #model: string | undefined;
  #usage: ModelUsage | undefined;
  #characters = 0;

  constructor(contentType: string) {
    this.#streamed = contentType.startsWith("text/event-stream");
  }

  write(chunk: Buffer): void {
    if (this.#tooLong) return;
    this.#text += this.#decoder.write(chunk);
    if (this.#streamed) {
      const lines = this.#text.split("\n");
      this.#text = lines.pop() as string;
      for (const line of lines) {
        if (line.startsWith("data:")) this.#event(parse(line.slice("data:".length)));
      }
    }
    if (this.#text.length > MAX_TEXT) {
      this.#tooLong = true;
      this.#text = "";
    }
  }

  usage(): ModelUsage | undefined {
    if (!this.#streamed && this.#usage === undefined) this.#answer(parse(this.#text));
    if (this.#usage !== undefined) return this.#usage;
    if (this.#model === undefined || this.#characters === 0) return undefined;
    return {
      model: this.#model,
      inputTokens: 0,
      outputTokens: Math.ceil(this.#characters / CHARACTERS_PER_TOKEN),
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      cacheWriteLongTokens: 0,
    };
  }

  /** A whole answer: a chat completion or a response. */
  #answer(answer: Json | undefined): void {
    const model = typeof answer?.model === "string" ? answer.model : this.#model;
    const usage = object(answer?.usage);
    if (model === undefined) return;
    this.#model = model;
    if (usage !== undefined) this.#usage = readUsage(model, usage);
  }

  #event(event: Json | undefined): void {
    if (event === undefined) return;
    // Responses API: the finished response carries the usage.
    if (typeof event.type === "string" && event.type.startsWith("response.")) {
      const response = object(event.response);
      if (response !== undefined) this.#answer(response);
      if (event.type === "response.output_text.delta" && typeof event.delta === "string") {
        this.#characters += event.delta.length;
      }
      return;
    }
    // Chat Completions: chunks with deltas, the usage in the last one.
    for (const choice of Array.isArray(event.choices) ? event.choices : []) {
      const delta = object(object(choice)?.delta) ?? {};
      for (const text of [delta.content, delta.reasoning_content]) {
        if (typeof text === "string") this.#characters += text.length;
      }
      for (const call of Array.isArray(delta.tool_calls) ? delta.tool_calls : []) {
        const args = object(object(call)?.function)?.arguments;
        if (typeof args === "string") this.#characters += args.length;
      }
    }
    this.#answer(event);
  }
}
