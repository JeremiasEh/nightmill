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
 */
export type ModelCredential =
  | { type: "api-key"; key: Secret }
  | { type: "oauth"; accessToken: Secret; expiresAt?: Date };

export const MODEL_CREDENTIAL_TYPES = ["api-key", "oauth"] as const;
export type ModelCredentialType = (typeof MODEL_CREDENTIAL_TYPES)[number];

export interface ModelProvider {
  /** The prefix of model ids in `factory.yaml`, such as `anthropic` in `anthropic/claude-opus-5-5`. */
  readonly provider: string;
  /** Base URL the proxy forwards to. */
  readonly upstream: string;
  /** The current credential; called per request, so it may refresh. */
  credential(): Promise<ModelCredential>;
  /** Headers the proxy sets on a forwarded request. */
  authHeaders(credential: ModelCredential): Record<string, Secret>;
}
