import {
  definePlugin,
  type ModelCredential,
  type ModelProvider,
  RefusedRequest,
  SDK_VERSION,
  Secret,
} from "@nightmill/sdk";
import { z } from "zod";
import { BedrockMeter } from "./bedrock-meter.js";
import { signV4 } from "./sigv4.js";

export const BedrockSettings = z
  .strictObject({
    /** The AWS region, such as `eu-central-1`. */
    region: z.string().regex(/^[a-z]{2}(?:-[a-z]+)+-\d+$/, "an AWS region, such as eu-central-1"),
    /**
     * `api-key`: a Bedrock API key (secret `api_key`). `aws`: access keys
     * (secrets `access_key_id`, `secret_access_key` and, for temporary ones,
     * `session_token`), with which the proxy signs each request.
     */
    credential: z.enum(["api-key", "aws"]).default("api-key"),
    /** Another endpoint of Bedrock's runtime, such as one in your VPC. */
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
    upstream: settings.upstream ?? `https://bedrock-runtime.${settings.region}.amazonaws.com`,
  }));

/** What a run may call: a model, nothing else of the account. */
const ACTIONS =
  /^\/model\/[^/]+\/(?:invoke|invoke-with-response-stream|converse|converse-stream|count-tokens)$/;

/**
 * Amazon Bedrock: Claude and the other models of an AWS account. The proxy
 * adds the API key, or signs each request with the access keys, and lets a
 * run call models only.
 */
export function bedrockProvider(options: {
  provider: string;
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
      return credential.type === "api-key"
        ? { authorization: new Secret(`Bearer ${credential.key.reveal()}`) }
        : {};
    },
    prepare(request, credential) {
      const path = request.url.pathname.slice(base.length);
      if (
        request.method !== "POST" ||
        !request.url.pathname.startsWith(base) ||
        !ACTIONS.test(path)
      ) {
        throw new RefusedRequest("a run may only call models of Bedrock");
      }
      if (credential.type !== "aws") return request;
      const headers = signV4(
        request,
        {
          accessKeyId: credential.accessKeyId.reveal(),
          secretAccessKey: credential.secretAccessKey.reveal(),
          ...(credential.sessionToken ? { sessionToken: credential.sessionToken.reveal() } : {}),
        },
        { region: options.region, service: "bedrock" },
      );
      return { ...request, headers };
    },
    modelOf({ path }) {
      const model = /\/model\/([^/]+)\/[^/]+$/.exec(path)?.[1];
      if (model === undefined) return undefined;
      try {
        return decodeURIComponent(model);
      } catch {
        return undefined;
      }
    },
    meter: (contentType, { path }) => new BedrockMeter(contentType, path),
  };
}

/** The `bedrock` model plugin. */
export default definePlugin({
  manifest: {
    kind: "model",
    name: "bedrock",
    sdkVersion: SDK_VERSION,
    description: "Amazon Bedrock, with an API key or access keys",
  },
  async create(settings, { secret, logger }): Promise<ModelProvider> {
    const { region, credential, upstream } = BedrockSettings.parse(settings);
    const read = async (): Promise<ModelCredential> => {
      if (credential === "api-key") return { type: "api-key", key: await secret("api_key") };
      const [accessKeyId, secretAccessKey] = await Promise.all([
        secret("access_key_id"),
        secret("secret_access_key"),
      ]);
      // Temporary keys come with a token; read for each request, as they are renewed.
      const sessionToken = await secret("session_token").catch(() => undefined);
      return {
        type: "aws",
        accessKeyId,
        secretAccessKey,
        ...(sessionToken ? { sessionToken } : {}),
      };
    };
    // Without one, the proxy still starts: an API key can be entered on the Setup page.
    await read().catch((error: Error) => logger.warn(error.message));
    return bedrockProvider({
      provider: "bedrock",
      region,
      upstream,
      credential: read,
      ...(credential === "api-key" ? { credentialName: "api_key" } : {}),
    });
  },
});
