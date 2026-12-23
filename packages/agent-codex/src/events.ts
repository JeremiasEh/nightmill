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
 * Reads `codex exec --json`, one JSON event per line. The agent's messages
 * become `message`; commands, file changes and MCP calls `tool`; the tokens
 * of the turn `usage`. A run is one turn: its end, `turn.completed` or
 * `turn.failed`, is the result, with the last message as the summary.
 */
export class EventReader {
  #last = "";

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
      case "item.started":
        return isObject(event.item) ? started(event.item) : [];
      case "item.completed":
        return isObject(event.item) ? this.#completed(event.item) : [];
      case "turn.completed":
        return this.#turnCompleted(event.usage);
      case "turn.failed": {
        this.#last = "";
        const error = isObject(event.error) ? text(event.error.message) : "";
        return [
          {
            type: "result",
            outcome: "failed",
            summary: clip(`Codex failed: ${error || "the turn failed"}`),
          },
        ];
      }
      // Such as retries after a model error; the turn ends with `turn.failed` if they do not help.
      case "error":
        return text(event.message) ? [{ type: "log", text: clip(text(event.message)) }] : [];
      default:
        return [];
    }
  }

  #completed(item: Json): AgentEvent[] {
    switch (item.type) {
      case "agent_message": {
        const message = text(item.text).trim();
        if (message === "") return [];
        this.#last = message;
        return [{ type: "message", text: clip(message) }];
      }
      case "command_execution":
        return item.status === "failed" ||
          (typeof item.exit_code === "number" && item.exit_code !== 0)
          ? [
              {
                type: "log",
                text: clip(
                  `The command ended with ${String(item.exit_code ?? "an error")}: ${text(item.command)}`,
                ),
              },
            ]
          : [];
      // Its patch is applied, not run: there is no start.
      case "file_change":
        return [{ type: "tool", name: "file_change", input: item.changes }];
      case "error":
        return text(item.message) ? [{ type: "log", text: clip(text(item.message)) }] : [];
      default:
        return [];
    }
  }

  #turnCompleted(usage: unknown): AgentEvent[] {
    const tokens = isObject(usage) ? usage : {};
    const cached = number(tokens.cached_input_tokens);
    const summary = this.#last || "Codex ended without a summary";
    this.#last = "";
    return [
      {
        type: "usage",
        // Codex does not name it here; the egress proxy counts by model.
        model: "codex",
        // Codex counts what came from the cache as input as well, as OpenAI does.
        inputTokens: Math.max(0, number(tokens.input_tokens) - cached),
        outputTokens: number(tokens.output_tokens),
        cacheReadTokens: cached,
        cacheWriteTokens: number(tokens.cache_write_input_tokens),
      },
      { type: "result", outcome: "succeeded", summary: clip(summary) },
    ];
  }
}

function started(item: Json): AgentEvent[] {
  switch (item.type) {
    case "command_execution":
      return [{ type: "tool", name: "shell", input: { command: text(item.command) } }];
    case "mcp_tool_call":
      return [
        {
          type: "tool",
          name: `mcp:${text(item.server)}/${text(item.tool)}`,
          input: item.arguments,
        },
      ];
    case "web_search":
      return [{ type: "tool", name: "web_search", input: { query: text(item.query) } }];
    default:
      return [];
  }
}
