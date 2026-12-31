import { AGENT_TASK_VARIABLE, type AgentTask, AgentTaskFileSchema } from "@nightmill/sdk";
import { describe, expect, it } from "vitest";
import plugin from "./plugin.js";
import { CustomRuntime } from "./runtime.js";

const image = `registry.example.com/agents/aider@sha256:${"b".repeat(64)}`;
const task: AgentTask = {
  runId: "run-1",
  stage: "implementation",
  model: "openai/gpt-5.5",
  modelEndpoint: "http://nightmill-egress:3128/model/openai/v1",
  prompt: "Add the button.",
  principles: [],
  organizationPrinciples: [],
  organizationSkills: [],
  feedback: [],
  mcpServers: [],
  workspace: "/workspace",
};

describe("a custom agent", () => {
  it("starts the image's command with the task, its own settings in it", () => {
    const runtime = new CustomRuntime({
      image,
      command: ["/usr/local/bin/aider-agent", "--quiet"],
      providers: ["openai"],
      settings: { editFormat: "diff" },
    });
    const invocation = runtime.invocation(task);
    expect(invocation).toMatchObject({
      image,
      command: ["/usr/local/bin/aider-agent", "--quiet"],
      env: { [AGENT_TASK_VARIABLE]: "/home/nightmill/.nightmill/task.json" },
      egress: [],
    });
    expect(AgentTaskFileSchema.parse(JSON.parse(invocation.files.at(-1)?.content ?? ""))).toEqual({
      contract: 1,
      agent: "custom",
      home: "/home/nightmill",
      settings: { editFormat: "diff" },
      brief: expect.stringContaining("Add the button."),
      task,
    });
  });

  it("runs the models of its providers", () => {
    const runtime = new CustomRuntime({ image, providers: ["openai", "ollama"] });
    expect(runtime.supports?.("openai/gpt-5.5")).toBe(true);
    expect(runtime.supports?.("ollama/qwen3:8b")).toBe(true);
    expect(runtime.supports?.("anthropic/claude-opus-5-5")).toBe(false);
    expect(runtime.supports?.("openai")).toBe(false);
    expect(runtime.invocation(task).command).toEqual(["nightmill-agent"]);
  });

  it("reads its events, and keeps its other output in the log", () => {
    const runtime = new CustomRuntime({ image, providers: ["openai"] });
    expect(runtime.parseLine('{"type":"result","outcome":"succeeded","summary":"Done."}')).toEqual([
      { type: "result", outcome: "succeeded", summary: "Done." },
    ]);
    expect(runtime.parseLine("Applied edit to app.ts")).toEqual([
      { type: "log", text: "Applied edit to app.ts" },
    ]);
  });

  it("wants a pinned image and the providers it speaks", async () => {
    expect(() => new CustomRuntime({ image: "aider:latest", providers: ["openai"] })).toThrow(
      /pin the image by digest/,
    );
    expect(() => new CustomRuntime({ image, providers: [] })).toThrow();
    expect(
      () => new CustomRuntime({ image, providers: ["openai"], egress: ["x.com"] } as never),
    ).toThrow();
    const runtime = await plugin.create({ image, providers: ["openai"] }, {} as never);
    expect(runtime.image).toBe(image);
  });
});
