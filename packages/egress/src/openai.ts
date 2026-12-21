import {
  definePlugin,
  type ModelCredential,
  type ModelProvider,
  SDK_VERSION,
  Secret,
} from "@nightmill/sdk";
import { z } from "zod";
import { OpenAiMeter } from "./openai-meter.js";

export const OpenAiSettings = z
  .strictObject({
    /** Base URL of the API, usually ending in `/v1`, such as `https://api.openai.com/v1`. */
    upstream: z.url({ protocol: /^https?$/ }).refine((text) => {
      const { username, password, hash, search } = new URL(text);
      return username === "" && password === "" && hash === "" && search === "";
    }, "must not contain a login, query or fragment"),
    /** `api-key` (the secret `api_key`, sent as `Authorization: Bearer`), or `none`. */
    credential: z.enum(["api-key", "none"]).default("api-key"),
    /** Allows `http://`, for a server in the same network, such as Ollama next to nightmill. */
    allowHttp: z.boolean().default(false),
  })
  .refine(
    ({ upstream, allowHttp }) => allowHttp || upstream.startsWith("https://"),
    "use https, or set `allowHttp: true` for a server in the same network",
  );

/**
 * Any API that speaks OpenAI's: OpenAI itself, Ollama, vLLM, llama.cpp,
 * LiteLLM and other gateways. Its name in `factory.yaml` is the one it has
 * under `models`, such as `ollama/qwen3`.
 */
export function openAiProvider(options: {
  provider: string;
  upstream: string;
  credential: () => Promise<ModelCredential>;
  credentialName?: string;
}): ModelProvider {
  return {
    provider: options.provider,
    upstream: options.upstream,
    ...(options.credentialName ? { credentialName: options.credentialName } : {}),
    credential: options.credential,
    authHeaders(credential) {
      const token =
        credential.type === "api-key"
          ? credential.key
          : credential.type === "oauth"
            ? credential.accessToken
            : undefined;
      return token ? { authorization: new Secret(`Bearer ${token.reveal()}`) } : {};
    },
    meter: (contentType) => new OpenAiMeter(contentType),
    models: { path: "/models" },
  };
}

/** The `openai` model plugin, for OpenAI-compatible APIs. */
export default definePlugin({
  manifest: {
    kind: "model",
    name: "openai",
    sdkVersion: SDK_VERSION,
    description: "Any OpenAI-compatible API, with an API key or, in your own network, none",
  },
  async create(settings, { secret, logger }): Promise<ModelProvider> {
    const { upstream, credential } = OpenAiSettings.parse(settings);
    const read = async (): Promise<ModelCredential> =>
      credential === "none" ? { type: "none" } : { type: "api-key", key: await secret("api_key") };
    // Without one, the proxy still starts: it can be entered on the Setup page.
    await read().catch((error: Error) => logger.warn(error.message));
    return openAiProvider({
      // The proxy names it after its key under `models`.
      provider: "openai",
      upstream,
      credential: read,
      ...(credential === "api-key" ? { credentialName: "api_key" } : {}),
    });
  },
});
