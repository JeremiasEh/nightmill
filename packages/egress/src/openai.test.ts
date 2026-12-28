import { Secret } from "@nightmill/sdk";
import { describe, expect, it } from "vitest";
import openai, { OpenAiSettings, openAiProvider } from "./openai.js";
import { OpenAiMeter } from "./openai-meter.js";

const none = { cacheWriteTokens: 0, cacheWriteLongTokens: 0 };

function meter(contentType: string, ...chunks: string[]) {
  const counting = new OpenAiMeter(contentType);
  // Split anywhere, as the network does.
  for (const chunk of chunks.join("").match(/[\s\S]{1,7}/g) ?? []) {
    counting.write(Buffer.from(chunk));
  }
  return counting.usage();
}

const sse = (...events: unknown[]) =>
  [...events.map((event) => `data: ${JSON.stringify(event)}\n\n`), "data: [DONE]\n\n"].join("");

describe("the OpenAI-compatible meter", () => {
  it("counts thinking that Gemini on Vertex AI leaves out of completion_tokens", () => {
    // As Vertex AI answered for google/gemini-helium, cut off while it still thought.
    const answer = (completion?: number) =>
      JSON.stringify({
        model: "google/gemini-helium",
        usage: {
          ...(completion === undefined ? {} : { completion_tokens: completion }),
          completion_tokens_details: { reasoning_tokens: 8 },
          prompt_tokens: 37,
          total_tokens: 45 + (completion ?? 0),
        },
      });
    expect(meter("application/json", answer())).toMatchObject({ inputTokens: 37, outputTokens: 8 });
    expect(meter("application/json", answer(5))).toMatchObject({ outputTokens: 13 });
    // OpenAI's own: thinking is in completion_tokens, and the total agrees.
    expect(
      meter(
        "application/json",
        JSON.stringify({
          model: "o4",
          usage: {
            prompt_tokens: 10,
            completion_tokens: 20,
            total_tokens: 30,
            completion_tokens_details: { reasoning_tokens: 15 },
          },
        }),
      ),
    ).toMatchObject({ inputTokens: 10, outputTokens: 20 });
  });

  it("reads a chat completion, cached input apart", () => {
    const answer = {
      model: "qwen3",
      choices: [{ message: { content: "Hi" } }],
      usage: {
        prompt_tokens: 100,
        completion_tokens: 7,
        prompt_tokens_details: { cached_tokens: 60 },
      },
    };
    expect(meter("application/json", JSON.stringify(answer))).toEqual({
      model: "qwen3",
      inputTokens: 40,
      outputTokens: 7,
      cacheReadTokens: 60,
      ...none,
    });
  });

  it("reads the usage at the end of a stream", () => {
    const stream = sse(
      { model: "qwen3", choices: [{ delta: { content: "Hel" } }] },
      { model: "qwen3", choices: [{ delta: { content: "lo" } }] },
      { model: "qwen3", choices: [], usage: { prompt_tokens: 12, completion_tokens: 3 } },
    );
    expect(meter("text/event-stream; charset=utf-8", stream)).toEqual({
      model: "qwen3",
      inputTokens: 12,
      outputTokens: 3,
      cacheReadTokens: 0,
      ...none,
    });
  });

  it("estimates the output of a stream that never says, tool calls included", () => {
    const stream = sse(
      { model: "m", choices: [{ delta: { content: "12345678" } }] },
      {
        model: "m",
        choices: [{ delta: { tool_calls: [{ function: { arguments: '{"a":1}' } }] } }],
      },
    );
    expect(meter("text/event-stream", stream)).toMatchObject({
      model: "m",
      inputTokens: 0,
      outputTokens: 4,
    });
  });

  it("reads the Responses API, whole and streamed", () => {
    const response = {
      model: "gpt-x",
      usage: { input_tokens: 50, output_tokens: 5, input_tokens_details: { cached_tokens: 10 } },
    };
    const expected = {
      model: "gpt-x",
      inputTokens: 40,
      outputTokens: 5,
      cacheReadTokens: 10,
      ...none,
    };
    expect(meter("application/json", JSON.stringify(response))).toEqual(expected);
    const stream = sse(
      { type: "response.created", response: { model: "gpt-x" } },
      { type: "response.output_text.delta", delta: "Hi" },
      { type: "response.completed", response },
    );
    expect(meter("text/event-stream", stream)).toEqual(expected);
  });

  it("says nothing of an answer without a model", () => {
    expect(meter("application/json", '{"error":"x"}')).toBeUndefined();
    expect(meter("text/event-stream", "data: nonsense\n\n")).toBeUndefined();
  });
});

describe("the openai model plugin", () => {
  it("sends an API key as a bearer token, and nothing for a server that asks for none", () => {
    const provider = (credential: () => Promise<never>) =>
      openAiProvider({ provider: "ollama", upstream: "http://ollama:11434/v1", credential });
    const keyed = provider(async () => ({ type: "api-key", key: new Secret("sk-1") }) as never);
    expect(keyed.authHeaders({ type: "api-key", key: new Secret("sk-1") })).toEqual({
      authorization: expect.any(Secret),
    });
    expect(
      keyed.authHeaders({ type: "api-key", key: new Secret("sk-1") }).authorization?.reveal(),
    ).toBe("Bearer sk-1");
    expect(keyed.authHeaders({ type: "none" })).toEqual({});
  });

  it("needs https, unless the server is in the same network and says so", () => {
    expect(() => OpenAiSettings.parse({ upstream: "http://ollama:11434/v1" })).toThrow("allowHttp");
    expect(
      OpenAiSettings.parse({
        upstream: "http://ollama:11434/v1",
        allowHttp: true,
        credential: "none",
      }),
    ).toEqual({ upstream: "http://ollama:11434/v1", allowHttp: true, credential: "none" });
    expect(OpenAiSettings.parse({ upstream: "https://api.openai.com/v1" }).credential).toBe(
      "api-key",
    );
    for (const upstream of ["https://u:p@x.test/v1", "https://x.test/v1?key=1", "ftp://x.test"]) {
      expect(() => OpenAiSettings.parse({ upstream })).toThrow();
    }
  });

  it("reads its key from the secret api_key, and needs none without one", async () => {
    const logger = { debug() {}, info() {}, warn() {}, error() {} };
    const keyed = await openai.create(
      { upstream: "https://api.openai.com/v1" },
      { logger, secret: async (name) => new Secret(`key of ${name}`) },
    );
    expect(keyed.credentialName).toBe("api_key");
    const credential = await keyed.credential();
    expect(credential.type === "api-key" && credential.key.reveal()).toBe("key of api_key");
    const open = await openai.create(
      { upstream: "http://llm:8080/v1", allowHttp: true, credential: "none" },
      {
        logger,
        secret: async () => {
          throw new Error("no secret is read");
        },
      },
    );
    expect(open.credentialName).toBeUndefined();
    expect(await open.credential()).toEqual({ type: "none" });
  });
});
