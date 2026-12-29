import type { AgentEvent } from "@nightmill/sdk";

type Json = Record<string, unknown>;

function isObject(value: unknown): value is Json {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function number(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : 0;
}

/** Longest text kept from a single event; the full output stays in the run's log. */
const MAX_TEXT = 16 * 1024;

function clip(text: string): string {
  return text.length > MAX_TEXT ? `${text.slice(0, MAX_TEXT)}… [truncated]` : text;
}

const text = (value: unknown) => (typeof value === "string" ? value : "");

/**
 * Reads `gemini --output-format stream-json`, one JSON event per line. The
 * model's text comes in pieces; they become one `message` once a tool is
 * called or the run ends. Tool calls become `tool`, failed ones and warnings
 * `log`. The last event, `result`, has the tokens of each model and the
 * outcome, with the last message as the summary.
 */
export class EventReader {
  /** The message coming in, piece by piece. */
  #message = "";
  /** The last whole one. */
  #last = "";
  /** The last error Gemini CLI reported, for a run that ends without one of its own. */
  #error = "";
  readonly #tools = new Map<string, string>();

  read(line: string): AgentEvent[] {
    const trimmed = line.trim();
    if (trimmed === "") return [];
    let event: unknown;
    try {
      event = JSON.parse(trimmed);
    } catch {
      return [{ type: "log", text: clip(trimmed) }];
    }
    if (!isObject(event)) return [{ type: "log", text: clip(trimmed) }];
    switch (event.type) {
      case "message":
        if (event.role !== "assistant") return [];
        if (event.delta === true) {
          this.#message += text(event.content);
          return [];
        }
        return [...this.#flush(), ...this.#whole(text(event.content))];
      case "tool_use": {
        const name = text(event.tool_name) || "tool";
        if (typeof event.tool_id === "string") this.#tools.set(event.tool_id, name);
        return [...this.#flush(), { type: "tool", name, input: event.parameters }];
      }
      case "tool_result": {
        if (event.status !== "error") return [];
        const name = this.#tools.get(text(event.tool_id)) ?? "a tool";
        const error = isObject(event.error) ? text(event.error.message) : "";
        return [{ type: "log", text: clip(`${name} failed${error ? `: ${error}` : ""}`) }];
      }
      // Warnings, such as a loop it stopped, and errors before the end.
      case "error": {
        const message = text(event.message);
        if (message === "") return this.#flush();
        if (event.severity === "error") this.#error = message;
        return [...this.#flush(), { type: "log", text: clip(message) }];
      }
      case "result":
        return [...this.#flush(), ...this.#result(event)];
      default:
        return [];
    }
  }

  #whole(message: string): AgentEvent[] {
    const trimmed = message.trim();
    if (trimmed === "") return [];
    this.#last = trimmed;
    return [{ type: "message", text: clip(trimmed) }];
  }

  #flush(): AgentEvent[] {
    const message = this.#message;
    this.#message = "";
    return this.#whole(message);
  }

  #result(event: Json): AgentEvent[] {
    const stats = isObject(event.stats) ? event.stats : {};
    const models = isObject(stats.models) ? stats.models : {};
    const usage: AgentEvent[] = Object.entries(models).flatMap(([model, tokens]) => {
      if (!isObject(tokens)) return [];
      // The prompt counts what came from the cache too. Thinking is not in
      // these counts; the egress proxy counts it, and its count wins.
      const cached = number(tokens.cached);
      const input = Math.max(0, number(tokens.input_tokens) - cached);
      const output = number(tokens.output_tokens);
      if (input + output + cached === 0) return [];
      return [
        { type: "usage", model, inputTokens: input, outputTokens: output, cacheReadTokens: cached },
      ];
    });
    const last = this.#last;
    const error = isObject(event.error) ? text(event.error.message) : "";
    const failure = error || this.#error;
    this.#last = "";
    this.#error = "";
    if (event.status === "success") {
      return [
        ...usage,
        {
          type: "result",
          outcome: "succeeded",
          summary: clip(last || "Gemini CLI ended without a summary"),
        },
      ];
    }
    return [
      ...usage,
      {
        type: "result",
        outcome: "failed",
        summary: clip(`Gemini CLI failed: ${failure || "the run ended with an error"}`),
      },
    ];
  }
}
