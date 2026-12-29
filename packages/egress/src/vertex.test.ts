import { createVerify, generateKeyPairSync } from "node:crypto";
import { type ModelRequest, RefusedRequest, Secret } from "@nightmill/sdk";
import { describe, expect, it } from "vitest";
import { GoogleTokens } from "./google-token.js";
import vertex, { VertexSettings, vertexProvider } from "./vertex.js";

const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const PRIVATE = privateKey.export({ type: "pkcs8", format: "pem" }).toString();

const keyFile = (changes: Record<string, unknown> = {}) =>
  new Secret(
    JSON.stringify({
      type: "service_account",
      client_email: "nightmill@shop.iam.gserviceaccount.com",
      private_key_id: "k1",
      private_key: PRIVATE,
      token_uri: "https://oauth2.googleapis.com/token",
      ...changes,
    }),
  );

/** Google's token endpoint, as far as a test needs it: checks the signed JWT. */
function tokenEndpoint() {
  const calls: Record<string, unknown>[] = [];
  const fake = (async (url: string | URL, init?: RequestInit) => {
    const form = new URLSearchParams(String(init?.body));
    const [header, claims, signature] = (form.get("assertion") ?? "").split(".") as [
      string,
      string,
      string,
    ];
    const valid = createVerify("RSA-SHA256")
      .update(`${header}.${claims}`)
      .verify(publicKey, Buffer.from(signature, "base64url"));
    calls.push({
      url: String(url),
      grant: form.get("grant_type"),
      valid,
      header: JSON.parse(Buffer.from(header, "base64url").toString()),
      claims: JSON.parse(Buffer.from(claims, "base64url").toString()),
    });
    if (!valid) return new Response('{"error":"invalid_grant"}', { status: 400 });
    return new Response(
      JSON.stringify({ access_token: `token-${calls.length}`, expires_in: 3600 }),
    );
  }) as typeof fetch;
  return { calls, fake };
}

describe("Google access tokens", () => {
  it("signs a JWT for the service account and keeps the token until shortly before it expires", async () => {
    const { calls, fake } = tokenEndpoint();
    let now = Date.parse("2026-12-18T10:00:00Z");
    const tokens = new GoogleTokens({ fetch: fake, now: () => now });
    const [first, same] = await Promise.all([tokens.token(keyFile()), tokens.token(keyFile())]);
    expect(first.token.reveal()).toBe("token-1");
    expect(same.token.reveal()).toBe("token-1");
    expect(first.expiresAt.toISOString()).toBe("2026-12-18T11:00:00.000Z");
    expect(calls).toEqual([
      {
        url: "https://oauth2.googleapis.com/token",
        grant: "urn:ietf:params:oauth:grant-type:jwt-bearer",
        valid: true,
        header: { alg: "RS256", typ: "JWT", kid: "k1" },
        claims: {
          iss: "nightmill@shop.iam.gserviceaccount.com",
          scope: "https://www.googleapis.com/auth/cloud-platform",
          aud: "https://oauth2.googleapis.com/token",
          iat: now / 1000,
          exp: now / 1000 + 3600,
        },
      },
    ]);
    now += 50 * 60 * 1000;
    expect((await tokens.token(keyFile())).token.reveal()).toBe("token-1");
    now += 6 * 60 * 1000;
    expect((await tokens.token(keyFile())).token.reveal()).toBe("token-2");
    // Another key file: a token of its own at once.
    expect((await tokens.token(keyFile({ private_key_id: "k2" }))).token.reveal()).toBe("token-3");
  });

  it("says what is wrong without showing the key", async () => {
    const { fake } = tokenEndpoint();
    const tokens = new GoogleTokens({ fetch: fake });
    const failure = (file: Secret) =>
      tokens.token(file).then(
        () => "",
        (error: Error) => error.message,
      );
    const notJson = await failure(new Secret(`not json ${PRIVATE}`));
    expect(notJson).toBe("the service account key is not a key file of a Google service account");
    expect(await failure(keyFile({ token_uri: "http://oauth2.test/token" }))).toContain(
      "not a key file",
    );
    const other = generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey;
    const refused = await failure(
      keyFile({ private_key: other.export({ type: "pkcs8", format: "pem" }).toString() }),
    );
    expect(refused).toBe(
      'Google refused a token for nightmill@shop.iam.gserviceaccount.com: 400 {"error":"invalid_grant"}',
    );
    expect(refused).not.toContain("PRIVATE KEY");
  });
});

describe("the vertex model plugin", () => {
  const UPSTREAM = "https://europe-west1-aiplatform.googleapis.com/v1";
  const provider = vertexProvider({
    provider: "vertex",
    project: "shop-prod",
    region: "europe-west1",
    upstream: UPSTREAM,
    credential: async () => ({ type: "oauth", accessToken: new Secret("ya29.token") }),
  });
  const request = (path: string, method = "POST"): ModelRequest => ({
    method,
    url: new URL(`${UPSTREAM}${path}`),
    headers: {},
    body: Buffer.from("{}"),
  });
  const credential = { type: "oauth", accessToken: new Secret("ya29.token") } as const;

  it("puts its own project and region into a call of Anthropic's models", async () => {
    for (const [asked, sent] of [
      [
        "/projects/nightmill/locations/global/publishers/anthropic/models/claude-sonnet-5-5:streamRawPredict",
        "/v1/projects/shop-prod/locations/europe-west1/publishers/anthropic/models/claude-sonnet-5-5:streamRawPredict",
      ],
      [
        "/projects/other/locations/us-east5/publishers/anthropic/models/count-tokens:rawPredict",
        "/v1/projects/shop-prod/locations/europe-west1/publishers/anthropic/models/count-tokens:rawPredict",
      ],
    ] as const) {
      const prepared = await provider.prepare?.(request(asked), credential);
      expect(prepared?.url.href).toBe(`https://europe-west1-aiplatform.googleapis.com${sent}`);
    }
    expect(provider.authHeaders(credential).authorization?.reveal()).toBe("Bearer ya29.token");
  });

  it.each([
    [
      "another publisher",
      "/projects/p/locations/l/publishers/meta/models/llama:streamGenerateContent",
      "POST",
    ],
    [
      "another method",
      "/projects/p/locations/l/publishers/anthropic/models/claude:predict",
      "POST",
    ],
    ["another service", "/projects/p/locations/l/endpoints", "POST"],
    ["a listing", "/projects/p/locations/l/publishers/anthropic/models/claude:rawPredict", "GET"],
  ])("refuses %s", (_, path, method) => {
    expect(() => provider.prepare?.(request(path, method), credential)).toThrow(RefusedRequest);
  });

  it("says which model a call asks for", () => {
    const body = Buffer.from("{}");
    const of = (path: string) => provider.modelOf?.({ method: "POST", path, body });
    expect(
      of("/projects/p/locations/l/publishers/anthropic/models/claude-opus-5-5@20261101:rawPredict"),
    ).toBe("claude-opus-5-5@20261101");
    expect(of("/projects/p/locations/l/publishers/anthropic/models")).toBeUndefined();
  });

  it("counts tokens for the model named as in the path", () => {
    const meter = provider.meter?.("application/json", {
      path: "/v1/projects/shop-prod/locations/europe-west1/publishers/anthropic/models/claude-sonnet-5-5:rawPredict",
    });
    meter?.write(
      Buffer.from(
        '{"model":"claude-sonnet-5-5-20261101","usage":{"input_tokens":3,"output_tokens":4}}',
      ),
    );
    expect(meter?.usage()).toMatchObject({
      model: "claude-sonnet-5-5",
      inputTokens: 3,
      outputTokens: 4,
    });
  });

  it("sends every other model to the project's OpenAI-compatible API", async () => {
    const sent =
      "https://europe-west1-aiplatform.googleapis.com/v1/projects/shop-prod/locations/europe-west1/endpoints/openapi/chat/completions";
    for (const asked of [
      "/chat/completions",
      "/projects/other/locations/us-central1/endpoints/openapi/chat/completions",
    ]) {
      expect((await provider.prepare?.(request(asked), credential))?.url.href).toBe(sent);
    }
    for (const path of [
      "/chat/completions/x",
      "/projects/p/locations/l/endpoints/other/chat/completions",
      "/embeddings",
    ]) {
      expect(() => provider.prepare?.(request(path), credential)).toThrow(RefusedRequest);
    }
    expect(() => provider.prepare?.(request("/chat/completions", "GET"), credential)).toThrow(
      RefusedRequest,
    );
  });

  it("names and counts such a model as the body does", () => {
    const body = Buffer.from('{"model":"google/gemini-2.5-pro","messages":[]}');
    expect(provider.modelOf?.({ method: "POST", path: "/chat/completions", body })).toBe(
      "google/gemini-2.5-pro",
    );
    const meter = provider.meter?.("application/json", {
      path: "/v1/projects/shop-prod/locations/europe-west1/endpoints/openapi/chat/completions",
    });
    meter?.write(
      Buffer.from(
        '{"model":"google/gemini-2.5-pro","usage":{"prompt_tokens":10,"completion_tokens":5}}',
      ),
    );
    expect(meter?.usage()).toMatchObject({
      model: "google/gemini-2.5-pro",
      inputTokens: 10,
      outputTokens: 5,
    });
  });

  it("sends Gemini's own API to the project's models, in the client's API version", async () => {
    const at = (version: string) =>
      `https://europe-west1-aiplatform.googleapis.com/${version}/projects/shop-prod/locations/europe-west1/publishers/google/models`;
    for (const [asked, sent] of [
      // Gemini CLI with a key of the express mode: no project, region or key of the proxy's.
      [
        "/v1beta1/publishers/google/models/gemini-helium:streamGenerateContent?alt=sse&key=placeholder",
        `${at("v1beta1")}/gemini-helium:streamGenerateContent?alt=sse`,
      ],
      [
        "/v1/projects/other/locations/global/publishers/google/models/gemini-2.5-pro:generateContent",
        `${at("v1")}/gemini-2.5-pro:generateContent`,
      ],
      [
        "/publishers/google/models/gemini-2.5-flash:countTokens",
        `${at("v1")}/gemini-2.5-flash:countTokens`,
      ],
    ] as const) {
      const prepared = await provider.prepare?.(request(asked), credential);
      expect(prepared?.url.href).toBe(sent);
    }
    for (const path of [
      "/v2/publishers/google/models/gemini:generateContent",
      "/v1beta1/publishers/google/models/gemini:predict",
      "/v1beta1/publishers/google/models/gemini:streamGenerateContent/x",
      "/v1beta1/publishers/google/models",
    ]) {
      expect(() => provider.prepare?.(request(path), credential)).toThrow(RefusedRequest);
    }
  });

  it("names and counts a Gemini call as factory.yaml names the model", () => {
    const body = Buffer.from("{}");
    expect(
      provider.modelOf?.({
        method: "POST",
        path: "/v1beta1/publishers/google/models/gemini-helium:streamGenerateContent",
        body,
      }),
    ).toBe("google/gemini-helium");
    const meter = provider.meter?.("text/event-stream", {
      path: "/v1beta1/projects/shop-prod/locations/europe-west1/publishers/google/models/gemini-helium:streamGenerateContent",
    });
    for (const part of [
      '{"candidates":[],"usageMetadata":{"promptTokenCount":120,"candidatesTokenCount":2}}',
      '{"candidates":[],"usageMetadata":{"promptTokenCount":120,"cachedContentTokenCount":100,"candidatesTokenCount":9,"thoughtsTokenCount":30,"totalTokenCount":159}}',
    ]) {
      meter?.write(Buffer.from(`data: ${part}\r\n\r\n`));
    }
    expect(meter?.usage()).toEqual({
      model: "google/gemini-helium",
      inputTokens: 20,
      outputTokens: 39,
      cacheReadTokens: 100,
      cacheWriteTokens: 0,
      cacheWriteLongTokens: 0,
    });
    // Not streamed: an object, or an array of the parts.
    for (const answer of [
      '{"usageMetadata":{"promptTokenCount":7,"candidatesTokenCount":3}}',
      '[{"usageMetadata":{"promptTokenCount":7,"candidatesTokenCount":1}},{"usageMetadata":{"promptTokenCount":7,"candidatesTokenCount":3}}]',
    ]) {
      const whole = provider.meter?.("application/json", {
        path: "/v1/projects/p/locations/l/publishers/google/models/gemini-2.5-pro:generateContent",
      });
      whole?.write(Buffer.from(answer));
      expect(whole?.usage()).toMatchObject({
        model: "google/gemini-2.5-pro",
        inputTokens: 7,
        outputTokens: 3,
      });
    }
  });

  it("knows Vertex AI's endpoint of the region", () => {
    expect(VertexSettings.parse({ project: "shop-prod", region: "global" })).toEqual({
      project: "shop-prod",
      region: "global",
      credential: "service-account",
      upstream: "https://aiplatform.googleapis.com/v1",
    });
    expect(VertexSettings.parse({ project: "shop-prod", region: "us-east5" }).upstream).toBe(
      "https://us-east5-aiplatform.googleapis.com/v1",
    );
    for (const settings of [
      { project: "Shop", region: "global" },
      { project: "shop-prod", region: "../x" },
      { project: "shop-prod", region: "global", upstream: "http://vertex.test/v1" },
    ]) {
      expect(() => VertexSettings.parse(settings)).toThrow();
    }
  });

  it("takes a token that something else keeps fresh", async () => {
    const logger = { debug() {}, info() {}, warn() {}, error() {} };
    const provider = await vertex.create(
      { project: "shop-prod", region: "global", credential: "access-token" },
      { logger, secret: async (name) => new Secret(`${name} value`) },
    );
    expect(provider.credentialName).toBeUndefined();
    const credential = await provider.credential();
    expect(credential.type === "oauth" && credential.accessToken.reveal()).toBe(
      "access_token value",
    );
  });
});
