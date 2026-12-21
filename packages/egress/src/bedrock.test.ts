import { crc32 } from "node:zlib";
import { type ModelRequest, RefusedRequest, Secret } from "@nightmill/sdk";
import { describe, expect, it } from "vitest";
import bedrock, { BedrockSettings, bedrockProvider } from "./bedrock.js";
import { BedrockMeter } from "./bedrock-meter.js";
import { signV4 } from "./sigv4.js";

const KEYS = {
  accessKeyId: "AKIDEXAMPLE",
  secretAccessKey: "wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY",
};
const MODEL = "eu.anthropic.claude-sonnet-5-5-v1%3A0";
const UPSTREAM = "https://bedrock-runtime.eu-central-1.amazonaws.com";
const none = { cacheReadTokens: 0, cacheWriteTokens: 0, cacheWriteLongTokens: 0 };

describe("AWS Signature Version 4", () => {
  // Expected values computed with botocore 1.40 (SigV4Auth), for the same requests and time.
  it.each([
    [
      `${UPSTREAM}/model/${MODEL}/invoke-with-response-stream`,
      '{"messages":[]}',
      undefined,
      "content-type;host;x-amz-content-sha256;x-amz-date",
      "feddb5fb756277b38ca6dc246ea18e3149fe44363cb12edde3a3d24a976dd74f",
    ],
    [
      // As Claude Code sends it: the colon not encoded.
      `${UPSTREAM}/model/eu.anthropic.claude-sonnet-5-5-v1:0/invoke-with-response-stream`,
      '{"messages":[]}',
      undefined,
      "content-type;host;x-amz-content-sha256;x-amz-date",
      "f1ce3a52cfc22433b9030e2afbbe284f4cf5c7a036268df6cbd9c25b5ae744f4",
    ],
    [
      `${UPSTREAM}/model/x/converse?b=2&a=1%202`,
      "",
      "SESSION/TOKEN==",
      "content-type;host;x-amz-content-sha256;x-amz-date;x-amz-security-token",
      "7ac88fec406431689fa76fc1e0c14a695eb00324947ab13e330ac91943ddf44e",
    ],
  ])("signs %s as AWS does", (url, body, sessionToken, signed, signature) => {
    const headers = signV4(
      {
        method: "POST",
        url: new URL(url),
        // Neither a placeholder credential nor other headers count.
        headers: {
          "content-type": "application/json",
          "user-agent": "x",
          authorization: "Bearer p",
        },
        body: Buffer.from(body),
      },
      { ...KEYS, ...(sessionToken ? { sessionToken } : {}) },
      { region: "eu-central-1", service: "bedrock", date: new Date("2026-12-18T09:30:00Z") },
    );
    expect(headers.authorization).toBe(
      `AWS4-HMAC-SHA256 Credential=AKIDEXAMPLE/20261218/eu-central-1/bedrock/aws4_request, SignedHeaders=${signed}, Signature=${signature}`,
    );
    expect(headers["user-agent"]).toBe("x");
    expect(headers["x-amz-date"]).toBe("20261218T093000Z");
  });
});

describe("the bedrock model plugin", () => {
  const request = (path: string, method = "POST"): ModelRequest => ({
    method,
    url: new URL(`${UPSTREAM}${path}`),
    headers: { "content-type": "application/json" },
    body: Buffer.from("{}"),
  });
  const provider = bedrockProvider({
    provider: "bedrock",
    region: "eu-central-1",
    upstream: UPSTREAM,
    credential: async () => ({ type: "none" }),
  });

  it("says which model a call asks for", () => {
    const body = Buffer.from("{}");
    const of = (path: string) => provider.modelOf?.({ method: "POST", path, body });
    expect(of("/model/eu.anthropic.claude-opus-5-5-v1%3A0/converse-stream")).toBe(
      "eu.anthropic.claude-opus-5-5-v1:0",
    );
    expect(of("/foundation-models")).toBeUndefined();
  });

  it("lets a run call models, and nothing else of the account", async () => {
    const key = { type: "api-key", key: new Secret("bedrock-key") } as const;
    for (const action of [
      "invoke",
      "invoke-with-response-stream",
      "converse",
      "converse-stream",
      "count-tokens",
    ]) {
      const allowed = request(`/model/${MODEL}/${action}`);
      expect(await provider.prepare?.(allowed, key)).toBe(allowed);
    }
    for (const [path, method] of [
      [`/model/${MODEL}/invoke`, "GET"],
      ["/foundation-models", "POST"],
      ["/model/a/b/invoke", "POST"],
      ["/guardrail/g/version/1/apply", "POST"],
      ["/async-invoke", "POST"],
    ] as const) {
      expect(() => provider.prepare?.(request(path, method), key)).toThrow(RefusedRequest);
    }
    expect(provider.authHeaders(key).authorization?.reveal()).toBe("Bearer bedrock-key");
  });

  it("signs with access keys instead", async () => {
    const prepared = await provider.prepare?.(request(`/model/${MODEL}/invoke`), {
      type: "aws",
      accessKeyId: new Secret(KEYS.accessKeyId),
      secretAccessKey: new Secret(KEYS.secretAccessKey),
      sessionToken: new Secret("TOKEN"),
    });
    expect(prepared?.headers.authorization).toMatch(/^AWS4-HMAC-SHA256 Credential=AKIDEXAMPLE\//);
    expect(prepared?.headers["x-amz-security-token"]).toBe("TOKEN");
    expect(provider.authHeaders({ type: "aws" } as never)).toEqual({});
  });

  it("knows Bedrock's endpoint of the region, and takes another over https", () => {
    expect(BedrockSettings.parse({ region: "eu-central-1" })).toEqual({
      region: "eu-central-1",
      credential: "api-key",
      upstream: UPSTREAM,
    });
    expect(
      BedrockSettings.parse({ region: "us-gov-west-1", upstream: "https://vpce-1.bedrock.test" })
        .upstream,
    ).toBe("https://vpce-1.bedrock.test");
    for (const settings of [
      {},
      { region: "eu central" },
      { region: "eu-central-1", upstream: "http://bedrock.test" },
      { region: "eu-central-1", credential: "oauth" },
    ]) {
      expect(() => BedrockSettings.parse(settings)).toThrow();
    }
  });

  it("reads access keys, with a session token if there is one", async () => {
    const logger = { debug() {}, info() {}, warn() {}, error() {} };
    const secrets: Record<string, string> = { access_key_id: "AKID", secret_access_key: "s3cr3t" };
    const secret = async (name: string) => {
      const value = secrets[name];
      if (value === undefined) throw new Error(`no ${name}`);
      return new Secret(value);
    };
    const keyed = await bedrock.create(
      { region: "eu-central-1", credential: "aws" },
      { logger, secret },
    );
    expect(keyed.credentialName).toBeUndefined();
    let credential = await keyed.credential();
    expect(credential.type === "aws" && credential.sessionToken).toBeUndefined();
    secrets.session_token = "renewed";
    credential = await keyed.credential();
    expect(credential.type === "aws" && credential.sessionToken?.reveal()).toBe("renewed");
    const api = await bedrock.create({ region: "eu-central-1" }, { logger, secret });
    expect(api.credentialName).toBe("api_key");
  });
});

/** One message of AWS's event stream. */
function message(headers: Record<string, string>, payload: unknown): Buffer {
  const encoded = Buffer.concat(
    Object.entries(headers).map(([name, value]) => {
      const head = Buffer.alloc(4 + name.length);
      head.writeUInt8(name.length, 0);
      head.write(name, 1);
      head.writeUInt8(7, 1 + name.length);
      head.writeUInt16BE(Buffer.byteLength(value), 2 + name.length);
      return Buffer.concat([head, Buffer.from(value)]);
    }),
  );
  const body = Buffer.from(JSON.stringify(payload));
  const prelude = Buffer.alloc(12);
  prelude.writeUInt32BE(16 + encoded.length + body.length, 0);
  prelude.writeUInt32BE(encoded.length, 4);
  prelude.writeUInt32BE(crc32(prelude.subarray(0, 8)), 8);
  const withoutChecksum = Buffer.concat([prelude, encoded, body]);
  const checksum = Buffer.alloc(4);
  checksum.writeUInt32BE(crc32(withoutChecksum), 0);
  return Buffer.concat([withoutChecksum, checksum]);
}

const chunk = (event: unknown) =>
  message(
    { ":event-type": "chunk", ":content-type": "application/json", ":message-type": "event" },
    { bytes: Buffer.from(JSON.stringify(event)).toString("base64") },
  );

function meter(contentType: string, path: string, data: Buffer) {
  const counting = new BedrockMeter(contentType, path);
  // Split anywhere, as the network does.
  for (let at = 0; at < data.length; at += 5) counting.write(data.subarray(at, at + 5));
  return counting.usage();
}

describe("the Bedrock meter", () => {
  const stream = "application/vnd.amazon.eventstream";

  it("reads the Messages API inside the event stream, and names the model as factory.yaml does", () => {
    const data = Buffer.concat([
      chunk({
        type: "message_start",
        message: {
          model: "claude-sonnet-5-5",
          usage: { input_tokens: 9, cache_read_input_tokens: 100, output_tokens: 1 },
        },
      }),
      chunk({ type: "content_block_delta", delta: { type: "text_delta", text: "Hi" } }),
      chunk({ type: "message_delta", usage: { output_tokens: 12 } }),
      chunk({ type: "message_stop", "amazon-bedrock-invocationMetrics": { inputTokenCount: 9 } }),
    ]);
    expect(meter(stream, `/model/${MODEL}/invoke-with-response-stream`, data)).toEqual({
      model: "eu.anthropic.claude-sonnet-5-5-v1:0",
      inputTokens: 9,
      outputTokens: 12,
      ...none,
      cacheReadTokens: 100,
    });
  });

  it("reads converse, streamed or not", () => {
    const usage = {
      inputTokens: 20,
      outputTokens: 5,
      cacheReadInputTokens: 3,
      cacheWriteInputTokens: 4,
    };
    const counted = {
      model: "m",
      inputTokens: 20,
      outputTokens: 5,
      cacheReadTokens: 3,
      cacheWriteTokens: 4,
      cacheWriteLongTokens: 0,
    };
    const data = Buffer.concat([
      message({ ":event-type": "contentBlockDelta" }, { delta: { text: "Hello" } }),
      message({ ":event-type": "messageStop" }, { stopReason: "end_turn" }),
      message({ ":event-type": "metadata" }, { usage, metrics: { latencyMs: 1 } }),
    ]);
    expect(meter(stream, "/model/m/converse-stream", data)).toEqual(counted);
    expect(
      meter("application/json", "/model/m/converse", Buffer.from(JSON.stringify({ usage }))),
    ).toEqual(counted);
  });

  it("reads invoke, counts nothing for count-tokens, and estimates a cut-off stream", () => {
    const answer = { model: "claude", usage: { input_tokens: 4, output_tokens: 2 } };
    expect(
      meter("application/json", "/model/m/invoke", Buffer.from(JSON.stringify(answer))),
    ).toEqual({
      model: "m",
      inputTokens: 4,
      outputTokens: 2,
      ...none,
    });
    expect(
      meter("application/json", "/model/m/count-tokens", Buffer.from('{"inputTokens":7}')),
    ).toBeUndefined();
    const cut = message(
      { ":event-type": "contentBlockDelta" },
      { delta: { toolUse: { input: '{"path":"a"}' } } },
    );
    expect(meter(stream, "/model/m/converse-stream", cut)?.outputTokens).toBe(3);
  });

  it("stops reading a stream that is not one, without throwing", () => {
    const counting = new BedrockMeter(stream, "/model/m/invoke-with-response-stream");
    counting.write(Buffer.from("this is not an event stream at all"));
    expect(counting.usage()).toBeUndefined();
  });
});
