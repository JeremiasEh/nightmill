import { readFileSync } from "node:fs";
import { type AgentTask, checkRunSpec, type RunSpec, SECRET_PLACEHOLDER } from "@nightmill/sdk";
import { describe, expect, it } from "vitest";
import { EventReader } from "./events.js";
import geminiCli from "./plugin.js";
import { GeminiCliRuntime } from "./runtime.js";

const image = `nightmill/agent-gemini-cli@sha256:${"d".repeat(64)}`;

const task: AgentTask = {
  runId: "run-1",
  stage: "implement",
  model: "vertex/google/gemini-2.5-pro",
  modelEndpoint: "http://nightmill-egress:3128/model/vertex",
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
const SETTINGS = "/home/nightmill/.gemini/settings.json";

describe("Gemini CLI's invocation", () => {
  const runtime = new GeminiCliRuntime({ image });

  it("runs Google's models on Vertex AI", () => {
    expect(runtime.supports("vertex/google/gemini-2.5-pro")).toBe(true);
    expect(runtime.supports("vertex/google/gemini-helium")).toBe(true);
    // Named so, a project's list of allowed models and the proxy disagree.
    expect(runtime.supports("vertex/gemini-2.5-pro")).toBe(false);
    expect(runtime.supports("vertex/claude-opus-5-5")).toBe(false);
    expect(runtime.supports("openai/gpt-5.5")).toBe(false);
    expect(runtime.supports("other/google/gemini-2.5-pro")).toBe(false);
    const named = new GeminiCliRuntime({ image, providers: ["google-eu"] });
    expect(named.supports("google-eu/google/gemini-2.5-pro")).toBe(true);
    expect(named.supports("vertex/google/gemini-2.5-pro")).toBe(false);
  });

  it("runs headless and approves itself, with the prompt on standard input, no extensions and only nightmill's MCP servers", () => {
    const invocation = runtime.invocation(task);
    expect(invocation.image).toBe(image);
    expect(invocation.command).toEqual([
      "/bin/sh",
      "-c",
      'cd "$1" && shift && exec gemini --output-format stream-json --approval-mode yolo --skip-trust --extensions none "$@" < "$0"',
      "/home/nightmill/.nightmill/prompt.md",
      "/work",
      "--model",
      "gemini-2.5-pro",
      "--allowed-mcp-server-names",
      "issues",
    ]);
    expect(invocation.egress).toEqual([]);
    const prompt = file(invocation, "/home/nightmill/.nightmill/prompt.md");
    expect(prompt).toContain("Implement ticket T-1");
    expect(prompt).toContain(
      "`/home/nightmill/.nightmill/principles/security.md` (your organization's)",
    );
    expect(file(invocation, "/home/nightmill/.gemini/skills/release/SKILL.md")).toBe(
      '---\nname: release\ndescription: "How we release"\n---\n\nTag it.\n',
    );
    // Without MCP servers, a name that is none: an empty list would allow all.
    expect(runtime.invocation({ ...task, mcpServers: [] }).command.slice(-2)).toEqual([
      "--allowed-mcp-server-names",
      "nightmill-none",
    ]);
  });

  it("reaches Vertex AI through the proxy, with a placeholder for the key, and every request on the run's model", () => {
    const invocation = runtime.invocation(task);
    expect(invocation.env).toEqual({
      GOOGLE_GENAI_USE_VERTEXAI: "true",
      GOOGLE_VERTEX_BASE_URL: "http://nightmill-egress:3128/model/vertex",
      GOOGLE_API_KEY: SECRET_PLACEHOLDER,
      GOOGLE_CLOUD_PROJECT: "",
      GOOGLE_CLOUD_LOCATION: "",
      GEMINI_CLI_SYSTEM_SETTINGS_PATH: "/etc/gemini-cli/settings.json",
      GEMINI_CLI_NO_RELAUNCH: "true",
      NO_BROWSER: "true",
    });
    expect(JSON.parse(file(invocation, SETTINGS) ?? "")).toEqual({
      model: { name: "gemini-2.5-pro" },
      modelConfigs: {
        customOverrides: [
          { match: { overrideScope: "core" }, modelConfig: { model: "gemini-2.5-pro" } },
        ],
      },
      mcpServers: { issues: { httpUrl: "http://nightmill-egress:3128/mcp/issues" } },
    });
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
      models: ["vertex"],
      mcp: ["issues"],
      about: { project: "shop", stage: "build", agent: "developer", model: "a/b", task: "" },
      isolation: "gvisor",
      limits: { cpus: 2, memoryMb: 4096, pids: 512, timeoutSeconds: 3600 },
    };
    expect(checkRunSpec(spec)).toEqual([]);
  });

  it("needs a pinned image and one of Google's models", async () => {
    await expect(
      geminiCli.create({ image: "nightmill/agent-gemini-cli:latest" }, {} as never),
    ).rejects.toThrow(/pin the image/);
    expect(() => runtime.invocation({ ...task, model: "vertex/gemini-2.5-pro" })).toThrow(
      /<provider>\/google\/<model>/,
    );
  });

  it("settings in the image that Gemini CLI takes, and that keep a run inside the proxy", () => {
    const image = (name: string) =>
      readFileSync(new URL(`../../../images/agent-gemini-cli/${name}`, import.meta.url), "utf8");
    const settings = JSON.parse(image("settings.json"));
    expect(settings.security.auth).toEqual({
      selectedType: "vertex-ai",
      enforcedType: "vertex-ai",
    });
    expect(settings.tools.exclude).toEqual(["google_web_search", "web_fetch", "invoke_agent"]);
    expect(settings.hooksConfig.enabled).toBe(false);
    expect(settings.experimental.enableAgents).toBe(false);
    expect(settings.context.fileName).toEqual(["AGENTS.md", "GEMINI.md"]);
    expect(image("policy.toml")).toMatch(
      /toolName = \["google_web_search", "web_fetch"\]\ndecision = "deny"/,
    );
    expect(image("Dockerfile")).toContain(
      "COPY policy.toml /etc/gemini-cli/policies/nightmill.toml",
    );
  });
});

const read = (name: string) => {
  const reader = new EventReader();
  return readFileSync(new URL(`fixtures/${name}`, import.meta.url), "utf8")
    .split("\n")
    .flatMap((line) => reader.read(line));
};

describe("Gemini CLI's events", () => {
  it("reads a real run: a command, the message, and the tokens of the model", () => {
    expect(read("run-command.jsonl")).toEqual([
      { type: "tool", name: "run_shell_command", input: { command: "echo hi > hi.txt" } },
      { type: "message", text: "Wrote hi.txt." },
      {
        type: "usage",
        model: "gemini-helium",
        inputTokens: 200,
        outputTokens: 20,
        cacheReadTokens: 0,
      },
      { type: "result", outcome: "succeeded", summary: "Wrote hi.txt." },
    ]);
  });

  it("reads a failed run: the error as the result", () => {
    expect(read("run-failed.jsonl")).toEqual([
      { type: "result", outcome: "failed", summary: "Gemini CLI failed: [API Error: wrong key]" },
    ]);
  });

  it("joins the pieces of a message, names failed tools, and keeps lines that are not JSON", () => {
    const reader = new EventReader();
    const line = (event: object) => JSON.stringify(event);
    expect(
      [
        line({ type: "message", role: "assistant", content: "Looking ", delta: true }),
        line({ type: "message", role: "assistant", content: "at it.", delta: true }),
        line({ type: "tool_use", tool_name: "read_file", tool_id: "t1", parameters: { p: 1 } }),
        line({
          type: "tool_result",
          tool_id: "t1",
          status: "error",
          error: { type: "FILE_NOT_FOUND", message: "no such file" },
        }),
        line({ type: "error", severity: "warning", message: "Loop detected, stopping execution" }),
        "Error: something",
        line({
          type: "result",
          status: "success",
          stats: {
            models: { "gemini-2.5-pro": { input_tokens: 50, output_tokens: 5, cached: 40 } },
          },
        }),
      ].flatMap((each) => reader.read(each)),
    ).toEqual([
      { type: "message", text: "Looking at it." },
      { type: "tool", name: "read_file", input: { p: 1 } },
      { type: "log", text: "read_file failed: no such file" },
      { type: "log", text: "Loop detected, stopping execution" },
      { type: "log", text: "Error: something" },
      {
        type: "usage",
        model: "gemini-2.5-pro",
        inputTokens: 10,
        outputTokens: 5,
        cacheReadTokens: 40,
      },
      { type: "result", outcome: "succeeded", summary: "Looking at it." },
    ]);
    // An invalid stream: the error before the end says why.
    expect(
      [
        line({
          type: "error",
          severity: "error",
          message: "The model returned an empty response.",
        }),
        line({ type: "result", status: "error", stats: {} }),
      ].flatMap((each) => reader.read(each)),
    ).toEqual([
      { type: "log", text: "The model returned an empty response." },
      {
        type: "result",
        outcome: "failed",
        summary: "Gemini CLI failed: The model returned an empty response.",
      },
    ]);
  });
});
