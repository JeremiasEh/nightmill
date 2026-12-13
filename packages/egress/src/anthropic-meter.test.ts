import { describe, expect, it } from "vitest";
import { AnthropicMeter } from "./anthropic-meter.js";

const event = (data: { type: string } & Record<string, unknown>) =>
  `event: ${data.type}\ndata: ${JSON.stringify(data)}\n\n`;
const start = event({
  type: "message_start",
  message: {
    model: "claude-opus-5-5",
    usage: {
      input_tokens: 25,
      cache_creation_input_tokens: 300,
      cache_creation: { ephemeral_5m_input_tokens: 100, ephemeral_1h_input_tokens: 200 },
      cache_read_input_tokens: 4000,
      output_tokens: 1,
    },
  },
});
const text = event({
  type: "content_block_delta",
  index: 0,
  delta: { type: "text_delta", text: "ä".repeat(40) },
});
const used = {
  model: "claude-opus-5-5",
  inputTokens: 25,
  outputTokens: 1,
  cacheReadTokens: 4000,
  cacheWriteTokens: 100,
  cacheWriteLongTokens: 200,
};

function read(body: string, contentType = "text/event-stream; charset=utf-8", size = 7) {
  const meter = new AnthropicMeter(contentType);
  const bytes = Buffer.from(body);
  for (let at = 0; at < bytes.length; at += size) meter.write(bytes.subarray(at, at + size));
  return meter.usage();
}

describe("AnthropicMeter", () => {
  it("reads a stream, however it is cut into chunks", () => {
    const end = event({ type: "message_delta", delta: {}, usage: { output_tokens: 89 } });
    for (const size of [1, 7, 10_000]) {
      expect(read(start + text + end, undefined, size)).toEqual({ ...used, outputTokens: 89 });
    }
  });

  it("estimates the output of a stream that was cut off", () => {
    expect(read(start)).toEqual(used);
    expect(read(`${start}${text}${text}event: content_bl`)).toEqual({ ...used, outputTokens: 20 });
  });

  it("reads an answer in one piece", () => {
    const message = { model: "m", usage: { input_tokens: 3, output_tokens: 4 } };
    expect(read(JSON.stringify(message), "application/json")).toEqual({
      model: "m",
      inputTokens: 3,
      outputTokens: 4,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      cacheWriteLongTokens: 0,
    });
  });

  it("counts nothing in other answers", () => {
    expect(read('{"input_tokens": 12}', "application/json")).toBeUndefined();
    expect(read("not JSON", "application/json")).toBeUndefined();
    expect(read("data: [1]\n\ndata: {\n\n")).toBeUndefined();
    expect(read('{"model":"m","usage":{"input_tokens":-5}}', "application/json")).toMatchObject({
      inputTokens: 0,
    });
  });
});
