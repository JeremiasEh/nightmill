import {
  definePlugin,
  type ModelCredential,
  type ModelProvider,
  type ModelUsage,
  RefusedRequest,
  SDK_VERSION,
  Secret,
  type UsageMeter,
} from "@nightmill/sdk";
import { z } from "zod";
import { AnthropicMeter } from "./anthropic-meter.js";
import { GoogleTokens } from "./google-token.js";

export const VertexSettings = z
  .strictObject({
    /** The Google Cloud project whose models runs use. */
    project: z.string().regex(/^[a-z][a-z0-9-]{4,28}[a-z0-9]$/, "a Google Cloud project id"),
    /** Where the models run: `global`, or a region such as `europe-west1`. */
    region: z
      .string()
      .regex(/^(?:global|[a-z]+-[a-z]+\d+)$/, "global, or a region such as europe-west1"),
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

/** Anthropic's models of a project, and nothing else of it. */
const CALL =
  /^\/projects\/[^/]+\/locations\/[^/]+\/publishers\/anthropic\/models\/([^/:]+):(rawPredict|streamRawPredict)$/;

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
 * Claude on Google Cloud's Vertex AI. The proxy adds an access token and puts
 * its own project and region into each path: a run cannot reach another
 * project with it, nor other services of this one.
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
      const call = request.url.pathname.startsWith(base)
        ? CALL.exec(request.url.pathname.slice(base.length))
        : null;
      if (request.method !== "POST" || call === null) {
        throw new RefusedRequest("a run may only call Anthropic's models on Vertex AI");
      }
      const url = new URL(request.url);
      url.pathname =
        `${base}/projects/${options.project}/locations/${options.region}` +
        `/publishers/anthropic/models/${call[1]}:${call[2]}`;
      return { ...request, url };
    },
    modelOf({ path }) {
      return modelInPath(path);
    },
    meter(contentType, { path }) {
      return new VertexMeter(contentType, modelInPath(path) ?? "");
    },
  };
}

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
    description: "Claude on Google Cloud's Vertex AI, with a service account",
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
