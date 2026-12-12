import type { AgentEvent } from "@nightmill/sdk";

type Json = Record<string, unknown>;

function isObject(value: unknown): value is Json {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function number(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

/** Longest text kept from a single event; the full output stays in the run's log. */
const MAX_TEXT = 16 * 1024;

function clip(text: string): string {
  return text.length > MAX_TEXT ? `${text.slice(0, MAX_TEXT)}… [truncated]` : text;
}

function assistant(message: Json): AgentEvent[] {
  const content = Array.isArray(message.content) ? message.content : [];
  const events: AgentEvent[] = [];
  for (const block of content) {
    if (!isObject(block)) continue;
    if (block.type === "text" && typeof block.text === "string" && block.text.trim() !== "") {
      events.push({ type: "message", text: clip(block.text) });
    } else if (block.type === "tool_use" && typeof block.name === "string") {
      events.push({ type: "tool", name: block.name, input: block.input });
    }
  }
  return events;
}

/** Tools that failed. What the others returned stays in the run's log. */
function toolFailures(message: Json): AgentEvent[] {
  const content = Array.isArray(message.content) ? message.content : [];
  return content.flatMap((block): AgentEvent[] => {
    if (!isObject(block) || block.type !== "tool_result" || block.is_error !== true) return [];
    const parts = Array.isArray(block.content) ? block.content : [{ text: block.content }];
    const text = parts
      .flatMap((part) => (isObject(part) && typeof part.text === "string" ? [part.text] : []))
      .join("\n");
    return [{ type: "log", text: clip(`The tool failed: ${text}`) }];
  });
}

function result(line: Json): AgentEvent[] {
  const events: AgentEvent[] = [];
  const models = isObject(line.modelUsage) ? line.modelUsage : {};
  for (const [model, usage] of Object.entries(models)) {
    if (!isObject(usage)) continue;
    events.push({
      type: "usage",
      model,
      inputTokens: number(usage.inputTokens),
      outputTokens: number(usage.outputTokens),
      cacheReadTokens: number(usage.cacheReadInputTokens),
      cacheWriteTokens: number(usage.cacheCreationInputTokens),
      costMicroUsd: Math.round(number(usage.costUSD) * 1_000_000),
    });
  }
  const failed = line.is_error === true || line.subtype !== "success";
  const summary =
    typeof line.result === "string" && line.result.trim() !== ""
      ? line.result
      : `Claude Code ended with \`${String(line.subtype ?? "unknown")}\``;
  events.push({ type: "result", outcome: failed ? "failed" : "succeeded", summary: clip(summary) });
  return events;
}

/**
 * Reads one line of `claude -p --output-format stream-json --verbose`.
 * Assistant messages become `message` and `tool` events; the final result
 * becomes `usage` per model and one `result`. A failed tool and anything that is not JSON is
 * become a `log` event.
 */
export function parseStreamLine(text: string): AgentEvent[] {
  const trimmed = text.trim();
  if (trimmed === "") return [];
  let line: unknown;
  try {
    line = JSON.parse(trimmed);
  } catch {
    return [{ type: "log", text: clip(trimmed) }];
  }
  if (!isObject(line)) return [{ type: "log", text: clip(trimmed) }];
  switch (line.type) {
    case "assistant":
      return isObject(line.message) ? assistant(line.message) : [];
    case "user":
      return isObject(line.message) ? toolFailures(line.message) : [];
    case "result":
      return result(line);
    case "system":
      return line.subtype === "init" && typeof line.model === "string"
        ? [{ type: "log", text: `Claude Code started with ${line.model}` }]
        : [];
    default:
      return [];
  }
}
