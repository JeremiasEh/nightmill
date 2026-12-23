import { readFileSync } from "node:fs";
import { type AgentTask, checkRunSpec, type RunSpec, SECRET_PLACEHOLDER } from "@nightmill/sdk";
import { describe, expect, it } from "vitest";
import { EventReader } from "./events.js";
import codex from "./plugin.js";
import { CodexRuntime } from "./runtime.js";

const image = `nightmill/agent-codex@sha256:${"d".repeat(64)}`;

const task: AgentTask = {
  runId: "run-1",
  stage: "implement",
  model: "openai/gpt-5.5",
  modelEndpoint: "http://nightmill-egress:3128/model/openai",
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
const CONFIG = "/home/nightmill/.codex/config.toml";

describe("Codex's invocation", () => {
  const runtime = new CodexRuntime({ image });

  it("runs models of providers with the Responses API, which Anthropic's lacks", () => {
    expect(runtime.supports("openai/gpt-5.5")).toBe(true);
    expect(runtime.supports("ollama/qwen3:8b")).toBe(true);
    expect(runtime.supports("anthropic/claude-opus-5-5")).toBe(false);
    expect(runtime.supports("gpt-5.5")).toBe(false);
    const some = new CodexRuntime({ image, providers: ["openai"] });
    expect(some.supports("openai/gpt-5.5")).toBe(true);
    expect(some.supports("ollama/qwen3:8b")).toBe(false);
  });

  it("runs headless, with the prompt on standard input, no sessions and no rules of the repository", () => {
    const invocation = runtime.invocation(task);
    expect(invocation.image).toBe(image);
    expect(invocation.command).toEqual([
      "/bin/sh",
      "-c",
      'exec codex exec --json --color never --ephemeral --skip-git-repo-check --ignore-rules --web-search disabled --dangerously-bypass-approvals-and-sandbox --cd "$1" - < "$0"',
      "/home/nightmill/.nightmill/prompt.md",
      "/work",
    ]);
    expect(invocation.env).toEqual({
      CODEX_HOME: "/home/nightmill/.codex",
      NIGHTMILL_MODEL_KEY: SECRET_PLACEHOLDER,
    });
    expect(invocation.egress).toEqual([]);
    const prompt = file(invocation, "/home/nightmill/.nightmill/prompt.md");
    expect(prompt).toContain("Implement ticket T-1");
    expect(prompt).toContain(
      "`/home/nightmill/.nightmill/principles/security.md` (your organization's)",
    );
    expect(file(invocation, "/home/nightmill/.codex/skills/release/SKILL.md")).toBe(
      '---\nname: release\ndescription: "How we release"\n---\n\nTag it.\n',
    );
  });

  it("reaches the model through the proxy, with a placeholder for the key", () => {
    const config = file(runtime.invocation(task), CONFIG);
    expect(config).toBe(
      [
        'model = "gpt-5.5"',
        'model_provider = "nightmill"',
        'approval_policy = "never"',
        'sandbox_mode = "danger-full-access"',
        'web_search = "disabled"',
        "check_for_update_on_startup = false",
        "",
        "[history]",
        'persistence = "none"',
        "",
        "[model_providers.nightmill]",
        'name = "openai"',
        'base_url = "http://nightmill-egress:3128/model/openai"',
        'env_key = "NIGHTMILL_MODEL_KEY"',
        'wire_api = "responses"',
        "",
        '[mcp_servers."issues"]',
        'url = "http://nightmill-egress:3128/mcp/issues"',
        "",
      ].join("\n"),
    );
  });

  it("tells Codex how much another provider's model holds, and quotes what it writes", () => {
    const config =
      file(
        new CodexRuntime({ image, contextWindow: 32_000 }).invocation({
          ...task,
          model: 'ollama/qwen"3\n[evil]',
        }),
        CONFIG,
      ) ?? "";
    expect(config).toContain("model_context_window = 32000\n");
    expect(config).toContain('model = "qwen\\"3\\n[evil]"\n');
    expect(config).not.toContain("\n[evil]");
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
      models: ["openai"],
      mcp: ["issues"],
      about: { project: "shop", stage: "build", agent: "developer", model: "a/b", task: "" },
      isolation: "gvisor",
      limits: { cpus: 2, memoryMb: 4096, pids: 512, timeoutSeconds: 3600 },
    };
    expect(checkRunSpec(spec)).toEqual([]);
  });

  it("needs a pinned image and a provider", async () => {
    await expect(
      codex.create({ image: "nightmill/agent-codex:latest" }, {} as never),
    ).rejects.toThrow(/pin the image/);
    expect(() => runtime.invocation({ ...task, model: "gpt-5.5" })).toThrow(/<provider>\/<model>/);
  });
});

const read = (name: string) => {
  const reader = new EventReader();
  return readFileSync(new URL(`fixtures/${name}`, import.meta.url), "utf8")
    .split("\n")
    .flatMap((line) => reader.read(line));
};

describe("Codex's events", () => {
  it("reads a real run: a command, its failure, the message, and the tokens of the turn", () => {
    expect(read("run-command.jsonl")).toEqual([
      { type: "log", text: expect.stringContaining("Model metadata for `qwen` not found") },
      {
        type: "tool",
        name: "shell",
        input: { command: "/bin/sh -lc 'echo hi > hi.txt && cat hi.txt && exit 3'" },
      },
      {
        type: "log",
        text: "The command ended with 3: /bin/sh -lc 'echo hi > hi.txt && cat hi.txt && exit 3'",
      },
      { type: "message", text: "Created hi.txt.\n\nIt says hi." },
      {
        type: "usage",
        model: "codex",
        inputTokens: 1600,
        outputTokens: 100,
        cacheReadTokens: 400,
        cacheWriteTokens: 0,
      },
      { type: "result", outcome: "succeeded", summary: "Created hi.txt.\n\nIt says hi." },
    ]);
  });

  it("reads a failed run: the retries, and what failed as the result", () => {
    const events = read("run-failed.jsonl");
    expect(events.filter(({ type }) => type === "log")).toHaveLength(7);
    expect(events.at(-1)).toEqual({
      type: "result",
      outcome: "failed",
      summary: expect.stringMatching(/^Codex failed: unexpected status 401 Unauthorized/),
    });
  });

  it("names MCP calls and file changes, and keeps lines that are not JSON", () => {
    const reader = new EventReader();
    const item = (type: string, item: object) => JSON.stringify({ type, item });
    expect(
      [
        item("item.started", {
          type: "mcp_tool_call",
          server: "issues",
          tool: "get",
          arguments: { id: 1 },
        }),
        item("item.completed", {
          type: "file_change",
          changes: [{ path: "a.ts", kind: "update" }],
        }),
        "panic: something",
        JSON.stringify({ type: "turn.completed", usage: {} }),
      ].flatMap((line) => reader.read(line)),
    ).toEqual([
      { type: "tool", name: "mcp:issues/get", input: { id: 1 } },
      { type: "tool", name: "file_change", input: [{ path: "a.ts", kind: "update" }] },
      { type: "log", text: "panic: something" },
      expect.objectContaining({ type: "usage", inputTokens: 0 }),
      { type: "result", outcome: "succeeded", summary: "Codex ended without a summary" },
    ]);
    expect(read("run-message.jsonl").at(-1)).toEqual({
      type: "result",
      outcome: "succeeded",
      summary: "done",
    });
  });
});
