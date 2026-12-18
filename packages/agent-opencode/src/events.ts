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
/** Sessions whose last text is kept until they finish; more are not running at once. */
const MAX_SESSIONS = 256;

function clip(text: string): string {
  return text.length > MAX_TEXT ? `${text.slice(0, MAX_TEXT)}… [truncated]` : text;
}

/**
 * Reads `opencode run --format json`, one JSON event per line. Text becomes
 * `message`, tool calls `tool`, the tokens of each step `usage`. OpenCode
 * sends no final result: the text of the last message is the summary, once a
 * step ends with `stop`. So it keeps that text for each session (a run has
 * one).
 */
export class EventReader {
  /** The text so far of the latest message, by session. */
  readonly #last = new Map<string, { message: string; text: string }>();

  read(text: string): AgentEvent[] {
    const trimmed = text.trim();
    if (trimmed === "") return [];
    let line: unknown;
    try {
      line = JSON.parse(trimmed);
    } catch {
      return [{ type: "log", text: clip(trimmed) }];
    }
    if (!isObject(line)) return [{ type: "log", text: clip(trimmed) }];
    const session = typeof line.sessionID === "string" ? line.sessionID : "";
    const part = isObject(line.part) ? line.part : {};
    switch (line.type) {
      case "text":
        return this.#text(session, part);
      case "tool_use":
        return tool(part);
      case "step_finish":
        return this.#stepFinish(session, part);
      case "error": {
        this.#last.delete(session);
        return [{ type: "result", outcome: "failed", summary: clip(errorText(line.error)) }];
      }
      default:
        return [];
    }
  }

  #text(session: string, part: Json): AgentEvent[] {
    if (typeof part.text !== "string" || part.text.trim() === "") return [];
    const message = typeof part.messageID === "string" ? part.messageID : "";
    const before = this.#last.get(session);
    const text =
      before?.message === message ? `${before.text}\n\n${part.text.trim()}` : part.text.trim();
    this.#last.delete(session);
    this.#last.set(session, { message, text });
    if (this.#last.size > MAX_SESSIONS) {
      const oldest = this.#last.keys().next().value;
      if (oldest !== undefined) this.#last.delete(oldest);
    }
    return [{ type: "message", text: clip(part.text.trim()) }];
  }

  #stepFinish(session: string, part: Json): AgentEvent[] {
    const tokens = isObject(part.tokens) ? part.tokens : {};
    const cache = isObject(tokens.cache) ? tokens.cache : {};
    const events: AgentEvent[] = [
      {
        type: "usage",
        // OpenCode does not name it here; the egress proxy counts by model.
        model: "opencode",
        inputTokens: number(tokens.input),
        outputTokens: number(tokens.output) + number(tokens.reasoning),
        cacheReadTokens: number(cache.read),
        cacheWriteTokens: number(cache.write),
        costMicroUsd: Math.round(number(part.cost) * 1_000_000),
      },
    ];
    if (part.reason === "stop") {
      const summary = this.#last.get(session)?.text ?? "OpenCode ended without a summary";
      this.#last.delete(session);
      events.push({ type: "result", outcome: "succeeded", summary: clip(summary) });
    }
    return events;
  }
}

function tool(part: Json): AgentEvent[] {
  const state = isObject(part.state) ? part.state : {};
  const name = typeof part.tool === "string" ? part.tool : "tool";
  const events: AgentEvent[] = [{ type: "tool", name, input: state.input }];
  if (state.status === "error") {
    events.push({ type: "log", text: clip(`The tool failed: ${String(state.error ?? "")}`) });
  }
  return events;
}

function errorText(error: unknown): string {
  if (!isObject(error)) return "OpenCode failed";
  const data = isObject(error.data) ? error.data : {};
  const message = typeof data.message === "string" ? data.message : undefined;
  const name = typeof error.name === "string" ? error.name : "Error";
  return `OpenCode failed: ${message ?? name}`;
}
