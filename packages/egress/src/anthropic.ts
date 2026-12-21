import {
  definePlugin,
  type ModelCredential,
  type ModelProvider,
  SDK_VERSION,
  Secret,
} from "@nightmill/sdk";
import { z } from "zod";
import { AnthropicMeter } from "./anthropic-meter.js";

export const ANTHROPIC_UPSTREAM = "https://api.anthropic.com";

/**
 * Anthropic's API. An API key goes into `x-api-key`; a subscription token
 * (from `claude setup-token`) into `Authorization: Bearer`. The CLI in the
 * sandbox sends the matching headers with a placeholder, which the proxy
 * replaces.
 */
export function anthropicProvider(options: {
  credential: () => Promise<ModelCredential>;
  upstream?: string;
  credentialName?: string;
}): ModelProvider {
  return {
    provider: "anthropic",
    upstream: options.upstream ?? ANTHROPIC_UPSTREAM,
    ...(options.credentialName ? { credentialName: options.credentialName } : {}),
    credential: options.credential,
    authHeaders(credential) {
      if (credential.type === "api-key") return { "x-api-key": credential.key };
      if (credential.type === "oauth") {
        return { authorization: new Secret(`Bearer ${credential.accessToken.reveal()}`) };
      }
      return {};
    },
    meter: (contentType) => new AnthropicMeter(contentType),
    models: { path: "/v1/models?limit=1000", headers: { "anthropic-version": "2023-06-01" } },
  };
}

export const AnthropicSettings = z.strictObject({
  /** `api-key` (secret `api_key`) or `oauth`, a subscription token (secret `oauth_token`). */
  credential: z.enum(["api-key", "oauth"]).default("api-key"),
  upstream: z
    .string()
    .url()
    .refine((url) => url.startsWith("https://"), "must be an https URL")
    .optional(),
});

/** The `anthropic` model plugin. */
export default definePlugin({
  manifest: {
    kind: "model",
    name: "anthropic",
    sdkVersion: SDK_VERSION,
    description: "Anthropic's API, with an API key or a subscription token",
  },
  async create(settings, { secret, logger }): Promise<ModelProvider> {
    const { credential, upstream } = AnthropicSettings.parse(settings);
    const credentialName = credential === "api-key" ? "api_key" : "oauth_token";
    // Read per request, so a rotated secret takes effect without a restart.
    const read = async (): Promise<ModelCredential> =>
      credential === "api-key"
        ? { type: "api-key", key: await secret("api_key") }
        : { type: "oauth", accessToken: await secret("oauth_token") };
    // Without one, the proxy still starts: it can be entered on the Setup page.
    await read().catch((error: Error) => logger.warn(error.message));
    return anthropicProvider({
      credential: read,
      credentialName,
      ...(upstream ? { upstream } : {}),
    });
  },
});
