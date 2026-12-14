import { StringDecoder } from "node:string_decoder";
import type { Secret } from "@nightmill/sdk";

/** A remote MCP server, as the operator set it up. */
export interface McpServer {
  url: string;
  /** Names of the tools runs may call; `*` stands for anything. */
  tools: readonly string[];
  /** Headers with the credential, read for each request. */
  headers: () => Promise<Record<string, Secret>>;
}

type Json = Record<string, unknown>;
export type RpcId = string | number;

const isObject = (value: unknown): value is Json =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const isId = (value: unknown): value is RpcId =>
  typeof value === "string" || Number.isSafeInteger(value);

const TOOL_NAME = /^[\w./-]{1,128}$/;

export function toolAllowed(name: unknown, patterns: readonly string[]): name is string {
  if (typeof name !== "string" || !TOOL_NAME.test(name)) return false;
  return patterns.some((pattern) => {
    const parts = pattern.split("*").map((part) => part.replace(/[.\\+?^${}()|[\]/-]/g, "\\$&"));
    return new RegExp(`^${parts.join(".*")}$`).test(name);
  });
}

/** What a run wants from a server. */
export type McpRequest =
  /** Passed on as `message`, which holds nothing but what we know. */
  | { type: "forward"; method: "initialize" | "ping" | "tools/list"; id: RpcId; message: Json }
  | { type: "call"; id: RpcId; tool: string; args: Json; message: Json }
  | { type: "notify"; method: string; message: Json }
  /** Nothing a server has to know. */
  | { type: "ignore" }
  | { type: "unsupported"; method: string; id: RpcId };

/**
 * Takes a message of the run apart. Throws if it is none. Only what is
 * needed to call tools gets through: what we do not know, we cannot check.
 */
export function readRequest(body: string): McpRequest {
  let input: unknown;
  try {
    input = JSON.parse(body);
  } catch {
    throw new Error("expected JSON");
  }
  if (Array.isArray(input)) throw new Error("send one message at a time");
  if (!isObject(input) || input.jsonrpc !== "2.0") throw new Error("expected a JSON-RPC message");
  const { method, id } = input;
  // An answer to a question of the server. We pass none of those on.
  if (method === undefined) return { type: "ignore" };
  if (typeof method !== "string") throw new Error("the method must be text");
  const params = isObject(input.params) ? input.params : {};
  const message = (given: Json): Json => ({
    jsonrpc: "2.0",
    ...(id === undefined ? {} : { id }),
    method,
    params: given,
  });
  if (id === undefined) {
    return method === "notifications/initialized" || method === "notifications/cancelled"
      ? { type: "notify", method, message: message(params) }
      : { type: "ignore" };
  }
  if (!isId(id)) throw new Error("the id must be text or an integer");
  switch (method) {
    case "initialize":
      // Without capabilities, the server has nothing to ask the run for.
      return { type: "forward", method, id, message: message({ ...params, capabilities: {} }) };
    case "ping":
    case "tools/list":
      return { type: "forward", method, id, message: message(params) };
    case "tools/call": {
      const { name, arguments: args = {}, _meta: meta } = params;
      if (typeof name !== "string" || !TOOL_NAME.test(name)) throw new Error("not a tool's name");
      if (!isObject(args)) throw new Error("a tool's arguments must be an object");
      const call = { name, arguments: args, ...(isObject(meta) ? { _meta: meta } : {}) };
      return { type: "call", id, tool: name, args, message: message(call) };
    }
    default:
      return { type: "unsupported", method: method.slice(0, 100), id };
  }
}

/** Tells the agent why, in a way it can react to. */
export const refusedCall = (id: RpcId, reason: string) => ({
  jsonrpc: "2.0",
  id,
  result: { isError: true, content: [{ type: "text", text: `nightmill egress: ${reason}` }] },
});

export const unsupportedMethod = (id: RpcId, method: string) => ({
  jsonrpc: "2.0",
  id,
  error: { code: -32601, message: `nightmill egress: ${method} is not supported` },
});

const NOTIFICATIONS = new Set([
  "notifications/progress",
  "notifications/message",
  "notifications/cancelled",
  "notifications/tools/list_changed",
]);

/**
 * What of a server's message reaches the run: the answer to its request,
 * without tools it may not call, and news about it. Undefined for the rest.
 */
export function filterAnswer(
  message: unknown,
  { id, method }: { id: RpcId; method: string },
  tools: readonly string[],
): Json | undefined {
  if (!isObject(message) || message.jsonrpc !== "2.0") return undefined;
  if (typeof message.method === "string") {
    return message.id === undefined && NOTIFICATIONS.has(message.method) ? message : undefined;
  }
  if (message.id !== id) return undefined;
  if (!isObject(message.result)) return message;
  const { result } = message;
  if (method === "initialize") {
    const capabilities = isObject(result.capabilities) ? result.capabilities : {};
    const known = "tools" in capabilities ? { tools: capabilities.tools } : {};
    return { ...message, result: { ...result, capabilities: known } };
  }
  if (method === "tools/list") {
    const offered = Array.isArray(result.tools) ? result.tools : [];
    const allowed = offered.filter((tool) => isObject(tool) && toolAllowed(tool.name, tools));
    return { ...message, result: { ...result, tools: allowed } };
  }
  return message;
}

/** Reads a stream of server-sent events, and answers the data of those that are complete. */
export class EventReader {
  readonly #decoder = new StringDecoder("utf8");
  #rest = "";
  #data: string[] = [];
  #size = 0;

  constructor(readonly limit: number) {}

  /** Throws once an event is larger than the limit. */
  write(chunk: Buffer): string[] {
    this.#rest += this.#decoder.write(chunk);
    const events: string[] = [];
    // A `\r` at the end may be the first half of a line's end.
    const lines = this.#rest.split(/\r\n|\n|\r(?!$)/);
    this.#rest = lines.pop() as string;
    for (const line of lines) {
      if (line === "") {
        if (this.#data.length > 0) events.push(this.#data.join("\n"));
        this.#data = [];
        this.#size = 0;
      } else if (line.startsWith("data:")) {
        const data = line.slice(line[5] === " " ? 6 : 5);
        this.#size += data.length;
        this.#data.push(data);
      }
    }
    if (this.#size + this.#rest.length > this.limit) throw new Error("the answer is too large");
    return events;
  }
}
