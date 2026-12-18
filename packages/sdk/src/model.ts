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
 */
export type ModelCredential =
  | { type: "api-key"; key: Secret }
  | { type: "oauth"; accessToken: Secret; expiresAt?: Date }
  | { type: "none" };

export const MODEL_CREDENTIAL_TYPES = ["api-key", "oauth", "none"] as const;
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
   * Counts the tokens of a successful answer, which arrives uncompressed.
   * Without it, only the agent itself says what a run has cost.
   */
  meter?(contentType: string): UsageMeter;
}
