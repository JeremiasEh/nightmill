import { StringDecoder } from "node:string_decoder";
import type { ModelUsage, UsageMeter } from "@nightmill/sdk";

/** Enough for any message; what is longer is passed on, but not read. */
const MAX_TEXT = 16 * 1024 * 1024;
/** Roughly, for text whose token count never arrived. */
const CHARACTERS_PER_TOKEN = 4;

type Json = Record<string, unknown>;
const object = (value: unknown): Json | undefined =>
  typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Json)
    : undefined;
const count = (value: unknown): number | undefined =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : undefined;

function parse(text: string): Json | undefined {
  try {
    return object(JSON.parse(text));
  } catch {
    return undefined;
  }
}

/**
 * Reads the token counts from an answer of the Messages API, streamed or not.
 * In a stream, `message_start` has the input and `message_delta` the output so
 * far. If the stream is cut off before that, the output is estimated from the
 * text that came: it is billed as well.
 */
export class AnthropicMeter implements UsageMeter {
  readonly #decoder = new StringDecoder("utf8");
  readonly #streamed: boolean;
  #text = "";
  #tooLong = false;
  #usage: ModelUsage | undefined;
  #characters = 0;
  #final = false;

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
    if (!this.#streamed && this.#usage === undefined) this.#message(parse(this.#text));
    if (this.#usage === undefined || !this.#streamed || this.#final) return this.#usage;
    const estimate = Math.ceil(this.#characters / CHARACTERS_PER_TOKEN);
    return { ...this.#usage, outputTokens: Math.max(this.#usage.outputTokens, estimate) };
  }

  #event(event: Json | undefined): void {
    if (event?.type === "message_start") {
      this.#message(object(event.message));
    } else if (event?.type === "content_block_delta") {
      const delta = object(event.delta) ?? {};
      for (const text of [delta.text, delta.thinking, delta.partial_json]) {
        if (typeof text === "string") this.#characters += text.length;
      }
    } else if (event?.type === "message_delta") {
      const usage = object(event.usage);
      if (usage === undefined || this.#usage === undefined) return;
      this.#read(usage, this.#usage);
      this.#final = count(usage.output_tokens) !== undefined;
    }
  }

  #message(message: Json | undefined): void {
    const usage = object(message?.usage);
    // Other answers, such as a list of models, have no usage.
    if (usage === undefined || typeof message?.model !== "string") return;
    this.#usage = {
      model: message.model,
      inputTokens: 0,
      outputTokens: 0,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      cacheWriteLongTokens: 0,
    };
    this.#read(usage, this.#usage);
  }

  /** The counts are totals, so later ones replace earlier ones. */
  #read(from: Json, into: ModelUsage): void {
    into.inputTokens = count(from.input_tokens) ?? into.inputTokens;
    into.outputTokens = count(from.output_tokens) ?? into.outputTokens;
    into.cacheReadTokens = count(from.cache_read_input_tokens) ?? into.cacheReadTokens;
    const written =
      count(from.cache_creation_input_tokens) ?? into.cacheWriteTokens + into.cacheWriteLongTokens;
    const long =
      count(object(from.cache_creation)?.ephemeral_1h_input_tokens) ?? into.cacheWriteLongTokens;
    into.cacheWriteLongTokens = Math.min(long, written);
    into.cacheWriteTokens = written - into.cacheWriteLongTokens;
  }
}
