import { readFileSync } from "node:fs";
import { type AgentTask, checkRunSpec, type RunSpec, SECRET_PLACEHOLDER } from "@nightmill/sdk";
import { describe, expect, it } from "vitest";
import { EventReader } from "./events.js";
import openCode from "./plugin.js";
import { OpenCodeRuntime } from "./runtime.js";

const image = `nightmill/agent-opencode@sha256:${"d".repeat(64)}`;

const task: AgentTask = {
  runId: "run-1",
  stage: "implement",
  model: "ollama/qwen3:8b",
  modelEndpoint: "http://nightmill-egress:3128/model/ollama",
  prompt: "Implement ticket T-1: add a health endpoint.",
  principles: ["docs/principles/testing.md"],
  organizationPrinciples: [{ name: "security", text: "No secrets in code." }],
  organizationSkills: [{ name: "release", description: "How we\nrelease", text: "Tag it." }],
  feedback: [],
  mcpServers: [{ name: "issues", url: "http://nightmill-egress:3128/mcp/issues" }],
  workspace: "/work",
};

const file = (invocation: { files: { path: string; content: string }[] }, path: string) =>
  invocation.files.find((each) => each.path === path)?.content;

describe("OpenCode's invocation", () => {
  const runtime = new OpenCodeRuntime({ image });

  it("runs any model with a provider", () => {
    expect(runtime.supports("openai/gpt-x")).toBe(true);
    expect(runtime.supports("ollama/qwen3:8b")).toBe(true);
    expect(runtime.supports("gpt-x")).toBe(false);
  });

  it("runs headless, with the prompt on standard input and nothing from outside", () => {
    const invocation = runtime.invocation(task);
    expect(invocation.image).toBe(image);
    expect(invocation.command).toEqual([
      "/bin/sh",
      "-c",
      'exec opencode run --pure --format json --auto --model "$1" < "$0"',
      "/home/nightmill/.nightmill/prompt.md",
      "ollama/qwen3:8b",
    ]);
    expect(invocation.env).toMatchObject({
      OPENCODE_CONFIG: "/home/nightmill/.nightmill/opencode.json",
      OPENCODE_PURE: "1",
      OPENCODE_DISABLE_PROJECT_CONFIG: "1",
      OPENCODE_DISABLE_MODELS_FETCH: "1",
      OPENCODE_DISABLE_AUTOUPDATE: "1",
    });
    expect(invocation.egress).toEqual([]);
    const prompt = file(invocation, "/home/nightmill/.nightmill/prompt.md");
    expect(prompt).toContain("Implement ticket T-1");
    expect(prompt).toContain(
      "`/home/nightmill/.nightmill/principles/security.md` (your organization's)",
    );
    expect(file(invocation, "/home/nightmill/.config/opencode/skills/release/SKILL.md")).toBe(
      '---\nname: release\ndescription: "How we release"\n---\n\nTag it.\n',
    );
  });

  it("reaches an OpenAI-compatible model through the proxy, with a placeholder for the key", () => {
    const config = JSON.parse(
      file(runtime.invocation(task), "/home/nightmill/.nightmill/opencode.json") ?? "",
    );
    expect(config).toMatchObject({
      autoupdate: false,
      share: "disabled",
      model: "ollama/qwen3:8b",
      small_model: "ollama/qwen3:8b",
      enabled_providers: ["ollama"],
      disabled_providers: ["opencode"],
      provider: {
        ollama: {
          npm: "@ai-sdk/openai-compatible",
          options: {
            baseURL: "http://nightmill-egress:3128/model/ollama",
            apiKey: SECRET_PLACEHOLDER,
          },
          models: {
            "qwen3:8b": { tool_call: true, limit: { context: 128_000, output: 16_000 } },
          },
        },
      },
      mcp: { issues: { type: "remote", url: "http://nightmill-egress:3128/mcp/issues" } },
    });
  });

  it("runs Vertex AI's models with their publisher, in its OpenAI-compatible API", () => {
    const vertex = {
      ...task,
      model: "vertex/google/gemini-2.5-pro",
      modelEndpoint: "http://nightmill-egress:3128/model/vertex",
    };
    const config = JSON.parse(
      file(runtime.invocation(vertex), "/home/nightmill/.nightmill/opencode.json") ?? "",
    );
    expect(config).toMatchObject({
      model: "vertex/google/gemini-2.5-pro",
      provider: {
        vertex: {
          npm: "@ai-sdk/openai-compatible",
          options: { baseURL: "http://nightmill-egress:3128/model/vertex" },
          models: { "google/gemini-2.5-pro": { tool_call: true } },
        },
      },
    });
  });

  it("speaks Anthropic's and OpenAI's own APIs to them, and as told to others", () => {
    const provider = (runtime: OpenCodeRuntime, model: string) => {
      const [name] = model.split("/");
      const invocation = runtime.invocation({
        ...task,
        model,
        modelEndpoint: `http://nightmill-egress:3128/model/${name}`,
      });
      const config = JSON.parse(file(invocation, "/home/nightmill/.nightmill/opencode.json") ?? "");
      return config.provider[name as string];
    };
    expect(provider(runtime, "anthropic/claude-sonnet-5-5")).toMatchObject({
      npm: "@ai-sdk/anthropic",
      // Anthropic's SDK expects the `/v1` in its base URL.
      options: { baseURL: "http://nightmill-egress:3128/model/anthropic/v1" },
    });
    expect(provider(runtime, "openai/gpt-x")).toMatchObject({
      npm: "@ai-sdk/openai",
      options: { baseURL: "http://nightmill-egress:3128/model/openai" },
    });
    const told = new OpenCodeRuntime({ image, apis: { gateway: "anthropic" } });
    expect(provider(told, "gateway/claude-opus-5-5").npm).toBe("@ai-sdk/anthropic");
    // A model may have slashes of its own.
    expect(Object.keys(provider(runtime, "router/meta/llama-4").models)).toEqual(["meta/llama-4"]);
  });

  it("passes the run checks: no credential anywhere", () => {
    const invocation = runtime.invocation(task);
    const spec: RunSpec = {
      runId: task.runId,
      image: invocation.image,
      command: invocation.command,
      env: invocation.env,
      files: invocation.files,
      workspace: { bundle: "file:in.bundle", branch: "nightmill/t-1", path: task.workspace },
      egress: invocation.egress,
      models: ["ollama"],
      mcp: ["issues"],
      about: { project: "shop", stage: "build", agent: "developer", model: "a/b", task: "" },
      isolation: "gvisor",
      limits: { cpus: 2, memoryMb: 4096, pids: 512, timeoutSeconds: 3600 },
    };
    expect(checkRunSpec(spec)).toEqual([]);
  });

  it("needs a pinned image and a provider", async () => {
    expect(() => new OpenCodeRuntime({ image: "nightmill/agent-opencode:latest" })).toThrow(
      "digest",
    );
    expect(() => runtime.invocation({ ...task, model: "qwen3" })).toThrow("<provider>/<model>");
    expect((await openCode.create({ image }, {} as never)).image).toBe(image);
  });
});

describe("OpenCode's events", () => {
  it("reads a real run: tool calls, messages, tokens per step, and the last text as the result", () => {
    const reader = new EventReader();
    const lines = readFileSync(new URL("./fixtures/run-success.jsonl", import.meta.url), "utf8")
      .split("\n")
      .filter(Boolean);
    const events = lines.flatMap((line) => reader.read(line));
    expect(events.map(({ type }) => type)).toEqual(["tool", "usage", "message", "usage", "result"]);
    expect(events[0]).toEqual({
      type: "tool",
      name: "write",
      input: { content: "hi", filePath: "/tmp/hello.txt" },
    });
    expect(events[1]).toEqual({
      type: "usage",
      model: "opencode",
      inputTokens: 7260,
      outputTokens: 32,
      cacheReadTokens: 5,
      cacheWriteTokens: 0,
      costMicroUsd: 0,
    });
    expect(events.at(-1)).toEqual({
      type: "result",
      outcome: "succeeded",
      summary: 'The file `hello.txt` has been successfully created with the content "hi".',
    });
  });

  it("joins the texts of the last message, and keeps runs apart", () => {
    const reader = new EventReader();
    const text = (session: string, message: string, words: string) =>
      JSON.stringify({
        type: "text",
        sessionID: session,
        part: { messageID: message, text: words },
      });
    const stop = (session: string) =>
      JSON.stringify({
        type: "step_finish",
        sessionID: session,
        part: { reason: "stop", tokens: {} },
      });
    reader.read(text("a", "m1", "Looking."));
    reader.read(text("a", "m2", "Done:"));
    reader.read(text("b", "x", "Other run."));
    reader.read(text("a", "m2", '```json\n{"verdict":"approve"}\n```'));
    expect(reader.read(stop("a")).at(-1)).toEqual({
      type: "result",
      outcome: "succeeded",
      summary: 'Done:\n\n```json\n{"verdict":"approve"}\n```',
    });
    expect(reader.read(stop("b")).at(-1)).toMatchObject({ summary: "Other run." });
  });

  it("reports errors, failed tools and lines that are not JSON", () => {
    const reader = new EventReader();
    expect(
      reader.read(
        JSON.stringify({
          type: "error",
          sessionID: "a",
          error: { name: "APIError", data: { message: "context length exceeded" } },
        }),
      ),
    ).toEqual([
      { type: "result", outcome: "failed", summary: "OpenCode failed: context length exceeded" },
    ]);
    expect(
      reader.read(
        JSON.stringify({
          type: "tool_use",
          part: {
            tool: "bash",
            state: { status: "error", input: { command: "x" }, error: "exit 1" },
          },
        }),
      ),
    ).toEqual([
      { type: "tool", name: "bash", input: { command: "x" } },
      { type: "log", text: "The tool failed: exit 1" },
    ]);
    expect(reader.read("warming up")).toEqual([{ type: "log", text: "warming up" }]);
    expect(reader.read(JSON.stringify({ type: "step_start" }))).toEqual([]);
  });
});
