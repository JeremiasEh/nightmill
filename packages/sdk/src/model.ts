/**
 * Model providers: Anthropic, OpenAI-compatible endpoints, ...
 *
 * Only the egress proxy uses a ModelProvider. Agents inside a sandbox talk to
 * the proxy and never see a credential; the proxy adds it on the way out.
 */
import type { Secret } from "./secret.js";

/**
 * - `api-key`: a key for the provider's API.
 * - `oauth`: a token from a subscription login. Whether a subscription may be
 *   used for automated runs depends on the provider's terms; the operator
 *   decides and has to enable it explicitly.
 * - `none`: a server in the operator's own network that asks for none.
 * - `aws`: access keys of AWS, with which the provider signs each request.
 */
export type ModelCredential =
  | { type: "api-key"; key: Secret }
  | { type: "oauth"; accessToken: Secret; expiresAt?: Date }
  | { type: "none" }
  | { type: "aws"; accessKeyId: Secret; secretAccessKey: Secret; sessionToken?: Secret };

export const MODEL_CREDENTIAL_TYPES = ["api-key", "oauth", "none", "aws"] as const;
export type ModelCredentialType = (typeof MODEL_CREDENTIAL_TYPES)[number];

/** The tokens a model used, each counted once. */
export interface ModelUsage {
  /** As the provider names it; with the provider in front (`<provider>/<model>`) outside the proxy. */
  model: string;
  /** Input that was neither read from nor written to a cache. */
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  /** Written to a cache that is kept longer, at a price of its own. */
  cacheWriteLongTokens: number;
}

/** Reads along with one answer of a model provider. Must not throw. */
export interface UsageMeter {
  write(chunk: Buffer): void;
  /** So far; undefined if the answer says nothing about tokens. */
  usage(): ModelUsage | undefined;
}

export interface ModelProvider {
  /** The prefix of model ids in `factory.yaml`, such as `anthropic` in `anthropic/claude-opus-5-5`. */
  readonly provider: string;
  /** Base URL the proxy forwards to. */
  readonly upstream: string;
  /** The secret it reads, such as `api_key`: what can be entered in nightmill's Setup page. */
  readonly credentialName?: string;
  /** The current credential; called per request, so it may refresh. */
  credential(): Promise<ModelCredential>;
  /** Headers the proxy sets on a forwarded request. */
  authHeaders(credential: ModelCredential): Record<string, Secret>;
  /**
   * Checks, rewrites or signs a request after the auth headers are set. With
   * it, the proxy reads the whole request first, up to a limit, and sends what
   * this returns, to the upstream's host only. Throws a {@link RefusedRequest}
   * to refuse it.
   */
  prepare?(
    request: ModelRequest,
    credential: ModelCredential,
  ): Promise<ModelRequest> | ModelRequest;
  /**
   * The model a request asks for, as after the provider in `factory.yaml`
   * (`claude-opus-5-5`), or undefined if it names none. Without it, the
   * `model` of a JSON body. Where a run may call only some models, the proxy
   * refuses a POST that names none, or another.
   */
  modelOf?(request: { method: string; path: string; body: Buffer }): string | undefined;
  /**
   * Counts the tokens of a successful answer, which arrives uncompressed.
   * Without it, only the agent itself says what a run has cost.
   */
  meter?(contentType: string, request: { path: string }): UsageMeter;
  /**
   * Where the provider lists the models it offers, relative to `upstream`, in
   * the form OpenAI's and Anthropic's APIs share: `{ data: [{ id }] }`. For
   * choosing models in the web interface; without it, they are typed.
   */
  readonly models?: { path: string; headers?: Record<string, string> };
  /**
   * Which addresses the upstream may have, checked for every connection, also
   * after a name resolves anew. Without it, any: the operator chose the address.
   */
  allowAddress?(address: string): boolean;
}

/**
 * The `model` of a JSON body, as Anthropic's and OpenAI's APIs name it;
 * undefined if none, or if it is named twice: another parser might take the
 * other one.
 */
export function modelInBody(body: Buffer): string | undefined {
  const text = body.toString("utf8");
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return undefined;
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return undefined;
  const model = (parsed as { model?: unknown }).model;
  if (typeof model !== "string" || model === "") return undefined;
  return topLevelKeys(text).filter((key) => key === "model").length === 1 ? model : undefined;
}

/** The keys of a JSON object's own level, as written, duplicates included; `text` is valid JSON. */
function topLevelKeys(text: string): string[] {
  const keys: string[] = [];
  let depth = 0;
  let at = 0;
  while (at < text.length) {
    const char = text[at];
    if (char === '"') {
      const start = at;
      at++;
      while (at < text.length && text[at] !== '"') at += text[at] === "\\" ? 2 : 1;
      at++;
      if (depth === 1) {
        let next = at;
        while (/\s/.test(text[next] ?? "")) next++;
        if (text[next] === ":") keys.push(JSON.parse(text.slice(start, at)) as string);
      }
      continue;
    }
    if (char === "{" || char === "[") depth++;
    else if (char === "}" || char === "]") depth--;
    at++;
  }
  return keys;
}

/** A request on its way to a model provider. */
export interface ModelRequest {
  method: string;
  /** Where it goes: the upstream with the path the run asked for. */
  url: URL;
  /** Lower case; the auth headers are among them, as plain text. */
  headers: Record<string, string>;
  body: Buffer;
}

/** A request a provider does not send on, with the reason the run gets. */
export class RefusedRequest extends Error {
  constructor(
    message: string,
    readonly status = 403,
  ) {
    super(message);
    this.name = "RefusedRequest";
  }
}
