import {
  definePlugin,
  type ModelCredential,
  type ModelProvider,
  type ModelUsage,
  modelInBody,
  RefusedRequest,
  SDK_VERSION,
  Secret,
  type UsageMeter,
} from "@nightmill/sdk";
import { z } from "zod";
import { AnthropicMeter } from "./anthropic-meter.js";
import { GeminiMeter } from "./gemini-meter.js";
import { GoogleTokens } from "./google-token.js";
import { OpenAiMeter } from "./openai-meter.js";

export const VertexSettings = z
  .strictObject({
    /** The Google Cloud project whose models runs use. */
    project: z.string().regex(/^[a-z][a-z0-9-]{4,28}[a-z0-9]$/, "a Google Cloud project id"),
    /** Where the models run: `global`, which serves the most, or a region such as `europe-west1`. */
    region: z
      .string()
      .regex(/^(?:global|[a-z]+-[a-z]+\d+)$/, "global, or a region such as europe-west1")
      .default("global"),
    /**
     * `service-account`: the key file of a service account (secret
     * `service_account`), from which the proxy gets access tokens.
     * `access-token`: a token (secret `access_token`) that something else
     * keeps fresh.
     */
    credential: z.enum(["service-account", "access-token"]).default("service-account"),
    /** Another endpoint of Vertex AI, such as one in your VPC; ends in `/v1`. */
    upstream: z
      .url({ protocol: /^https$/ })
      .refine((text) => {
        const { username, password, hash, search } = new URL(text);
        return username === "" && password === "" && hash === "" && search === "";
      }, "must not contain a login, query or fragment")
      .optional(),
  })
  .transform((settings) => ({
    ...settings,
    upstream:
      settings.upstream ??
      (settings.region === "global"
        ? "https://aiplatform.googleapis.com/v1"
        : `https://${settings.region}-aiplatform.googleapis.com/v1`),
  }));

/** Anthropic's models of a project, in Anthropic's API. */
const CALL =
  /^\/projects\/[^/]+\/locations\/[^/]+\/publishers\/anthropic\/models\/([^/:]+):(rawPredict|streamRawPredict)$/;
/**
 * Every other model of Vertex AI (Google's, such as `google/gemini-2.5-pro`,
 * and the open models it hosts) in its OpenAI-compatible API: as
 * `/chat/completions` under the provider's address, as OpenAI's clients ask,
 * or with a project and region, which the proxy replaces.
 */
const CHAT = /^\/(?:projects\/[^/]+\/locations\/[^/]+\/endpoints\/openapi\/)?chat\/completions$/;
/**
 * Google's models in Gemini's own API, as Gemini CLI and Google's SDKs ask:
 * with an API version of their own or none, with a project and region or
 * none (a key of Vertex AI's express mode); the proxy puts in its own.
 */
const GEMINI =
  /^\/(?:(v1|v1beta1)\/)?(?:projects\/[^/]+\/locations\/[^/]+\/)?publishers\/google\/models\/([^/:]+):(generateContent|streamGenerateContent|countTokens)$/;

/** Anthropic's meter, but the model named as in the path, as `factory.yaml` names it. */
class VertexMeter implements UsageMeter {
  readonly #meter: AnthropicMeter;
  constructor(
    contentType: string,
    readonly model: string,
  ) {
    this.#meter = new AnthropicMeter(contentType);
  }
  write(chunk: Buffer): void {
    this.#meter.write(chunk);
  }
  usage(): ModelUsage | undefined {
    const usage = this.#meter.usage();
    return usage && { ...usage, model: this.model };
  }
}

/**
 * Models on Google Cloud's Vertex AI: Claude in Anthropic's API, Google's in
 * Gemini's own API too, every other one in the OpenAI-compatible API. The
 * proxy adds an access token and puts its own project and region into each
 * path: a run cannot reach another project with it, nor other services of
 * this one.
 */
export function vertexProvider(options: {
  provider: string;
  project: string;
  region: string;
  upstream: string;
  credential: () => Promise<ModelCredential>;
  credentialName?: string;
}): ModelProvider {
  const base = new URL(options.upstream).pathname.replace(/\/+$/, "");
  return {
    provider: options.provider,
    upstream: options.upstream,
    ...(options.credentialName ? { credentialName: options.credentialName } : {}),
    credential: options.credential,
    authHeaders(credential) {
      return credential.type === "oauth"
        ? { authorization: new Secret(`Bearer ${credential.accessToken.reveal()}`) }
        : {};
    },
    prepare(request) {
      const path = request.url.pathname.startsWith(base)
        ? request.url.pathname.slice(base.length)
        : undefined;
      const call = path === undefined ? null : CALL.exec(path);
      const gemini = path === undefined ? null : GEMINI.exec(path);
      const where = (version = base) =>
        `${version}/projects/${options.project}/locations/${options.region}`;
      const url = new URL(request.url);
      if (request.method === "POST" && call !== null) {
        url.pathname = `${where()}/publishers/anthropic/models/${call[1]}:${call[2]}`;
      } else if (request.method === "POST" && gemini !== null) {
        // The API version the client speaks, which has the fields it sends.
        const version =
          gemini[1] !== undefined && base.endsWith("/v1")
            ? `${base.slice(0, -3)}/${gemini[1]}`
            : base;
        url.pathname = `${where(version)}/publishers/google/models/${gemini[2]}:${gemini[3]}`;
        // The key a client sends there is the proxy's placeholder: the access token stands for it.
        url.searchParams.delete("key");
      } else if (request.method === "POST" && path !== undefined && CHAT.test(path)) {
        url.pathname = `${where()}/endpoints/openapi/chat/completions`;
      } else {
        throw new RefusedRequest(
          "a run may only call models on Vertex AI: Anthropic's API (rawPredict), Gemini's (generateContent) or chat/completions",
        );
      }
      return { ...request, url };
    },
    modelOf({ path, body }) {
      if (isAnthropic(path)) return modelInPath(path);
      if (isGemini(path)) return googleModel(path);
      return modelInBody(body);
    },
    meter(contentType, { path }) {
      if (isAnthropic(path)) return new VertexMeter(contentType, modelInPath(path) ?? "");
      if (isGemini(path)) return new GeminiMeter(contentType, googleModel(path) ?? "");
      return new OpenAiMeter(contentType);
    },
  };
}

const isAnthropic = (path: string) => path.includes("/publishers/anthropic/models/");
const isGemini = (path: string) => path.includes("/publishers/google/models/");
/** As `factory.yaml` and the OpenAI-compatible API name it: `google/gemini-2.5-pro`. */
const googleModel = (path: string) => {
  const model = modelInPath(path);
  return model === undefined ? undefined : `google/${model}`;
};

/** The model of a path such as `.../models/claude-opus-5-5:rawPredict`. */
function modelInPath(path: string): string | undefined {
  const model = /\/models\/([^/:]+):[^/]*$/.exec(path)?.[1];
  if (model === undefined) return undefined;
  try {
    return decodeURIComponent(model);
  } catch {
    return undefined;
  }
}

/** The `vertex` model plugin. */
export default definePlugin({
  manifest: {
    kind: "model",
    name: "vertex",
    sdkVersion: SDK_VERSION,
    description:
      "Models on Google Cloud's Vertex AI, Claude, Gemini and others, with a service account",
  },
  async create(settings, { secret, logger }): Promise<ModelProvider> {
    const { project, region, credential, upstream } = VertexSettings.parse(settings);
    const tokens = new GoogleTokens();
    const read = async (): Promise<ModelCredential> => {
      if (credential === "access-token") {
        return { type: "oauth", accessToken: await secret("access_token") };
      }
      const { token, expiresAt } = await tokens.token(await secret("service_account"));
      return { type: "oauth", accessToken: token, expiresAt };
    };
    // Without one, the proxy still starts: a key file can be entered on the Setup page.
    await read().catch((error: Error) => logger.warn(error.message));
    return vertexProvider({
      provider: "vertex",
      project,
      region,
      upstream,
      credential: read,
      // A token that lasts an hour is no use to enter by hand.
      ...(credential === "service-account" ? { credentialName: "service_account" } : {}),
    });
  },
});
