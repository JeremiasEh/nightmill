import type { ModelUsage, UsageMeter } from "@nightmill/sdk";
import { AnthropicMeter } from "./anthropic-meter.js";

/** Enough for any message of a stream; a longer one ends the reading, not the answer. */
const MAX_MESSAGE = 16 * 1024 * 1024;
/** Enough for any whole answer; what is longer is passed on, but not read. */
const MAX_TEXT = 16 * 1024 * 1024;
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

/** The size in bytes of each type of header value in the event stream, after its type. */
const FIXED: Record<number, number> = { 0: 0, 1: 0, 2: 1, 3: 2, 4: 4, 5: 8, 8: 8, 9: 16 };

/**
 * The string headers of one message of AWS's event stream
 * (`application/vnd.amazon.eventstream`), such as `:event-type`.
 */
function headersOf(bytes: Buffer): Map<string, string> {
  const headers = new Map<string, string>();
  let at = 0;
  while (at < bytes.length) {
    const length = bytes.readUInt8(at);
    const name = bytes.toString("utf8", at + 1, at + 1 + length);
    const type = bytes.readUInt8(at + 1 + length);
    at += 2 + length;
    if (type === 6 || type === 7) {
      const size = bytes.readUInt16BE(at);
      if (type === 7) headers.set(name, bytes.toString("utf8", at + 2, at + 2 + size));
      at += 2 + size;
    } else {
      const size = FIXED[type];
      if (size === undefined) break;
      at += size;
    }
  }
  return headers;
}

/**
 * Reads the token counts from Bedrock's answers: of `invoke` (the Messages
 * API in a JSON body), `invoke-with-response-stream` (its events, each in a
 * message of AWS's event stream), and of `converse` and `converse-stream`.
 * The model is the one in the path, as `factory.yaml` names it.
 */
export class BedrockMeter implements UsageMeter {
  readonly #model: string;
  readonly #kind: "stream" | "converse" | "invoke";
  /** For the Messages API inside `invoke` and `invoke-with-response-stream`. */
  readonly #messages: AnthropicMeter;
  #pending = Buffer.alloc(0);
  #text = "";
  #broken = false;
  #converse: ModelUsage | undefined;
  #characters = 0;

  constructor(contentType: string, path: string) {
    const segments = path.split("/");
    let model = segments.at(-2) ?? "";
    try {
      model = decodeURIComponent(model);
    } catch {}
    this.#model = model;
    const action = segments.at(-1);
    this.#kind = contentType.startsWith("application/vnd.amazon.eventstream")
      ? "stream"
      : action === "converse"
        ? "converse"
        : "invoke";
    this.#messages = new AnthropicMeter(
      this.#kind === "stream" ? "text/event-stream" : contentType,
    );
  }

  write(chunk: Buffer): void {
    if (this.#broken) return;
    if (this.#kind === "invoke") {
      this.#messages.write(chunk);
      return;
    }
    if (this.#kind === "converse") {
      this.#text += chunk.toString("utf8");
      if (this.#text.length > MAX_TEXT) this.#broken = true;
      return;
    }
    this.#pending = Buffer.concat([this.#pending, chunk]);
    while (this.#pending.length >= 12) {
      const total = this.#pending.readUInt32BE(0);
      const headerLength = this.#pending.readUInt32BE(4);
      if (total < 16 || total > MAX_MESSAGE || headerLength > total - 16) {
        this.#broken = true;
        return;
      }
      if (this.#pending.length < total) return;
      // Prelude (lengths and their checksum), headers, payload, checksum.
      const headers = headersOf(this.#pending.subarray(12, 12 + headerLength));
      const payload = this.#pending.subarray(12 + headerLength, total - 4).toString("utf8");
      this.#pending = this.#pending.subarray(total);
      this.#event(headers.get(":event-type"), parse(payload));
    }
  }

  usage(): ModelUsage | undefined {
    if (this.#kind === "converse" && this.#converse === undefined) {
      this.#read(object(parse(this.#text)?.usage));
    }
    const usage = this.#converse ?? this.#messages.usage();
    if (usage === undefined) {
      if (this.#characters === 0) return undefined;
      // A stream cut off before its counts: the output that came is billed as well.
      return {
        model: this.#model,
        inputTokens: 0,
        outputTokens: Math.ceil(this.#characters / CHARACTERS_PER_TOKEN),
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        cacheWriteLongTokens: 0,
      };
    }
    return { ...usage, model: this.#model };
  }

  #event(type: string | undefined, payload: Json | undefined): void {
    if (payload === undefined) return;
    if (type === "chunk" && typeof payload.bytes === "string") {
      // An event of the Messages API, as Anthropic streams it.
      const event = parse(Buffer.from(payload.bytes, "base64").toString("utf8"));
      if (event !== undefined)
        this.#messages.write(Buffer.from(`data: ${JSON.stringify(event)}\n`));
    } else if (type === "contentBlockDelta") {
      const delta = object(payload.delta) ?? {};
      const tool = object(delta.toolUse) ?? {};
      for (const text of [delta.text, tool.input, object(delta.reasoningContent)?.text]) {
        if (typeof text === "string") this.#characters += text.length;
      }
    } else if (type === "metadata") {
      this.#read(object(payload.usage));
    }
  }

  /** Converse's counts: its input includes neither cache reads nor cache writes. */
  #read(usage: Json | undefined): void {
    if (usage === undefined) return;
    this.#converse = {
      model: this.#model,
      inputTokens: count(usage.inputTokens),
      outputTokens: count(usage.outputTokens),
      cacheReadTokens: count(usage.cacheReadInputTokens),
      cacheWriteTokens: count(usage.cacheWriteInputTokens),
      cacheWriteLongTokens: 0,
    };
  }
}
