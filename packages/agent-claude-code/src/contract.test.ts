import { AGENT_TASK_VARIABLE, type AgentTask, AgentTaskFileSchema } from "@nightmill/sdk";
import { describe, expect, it } from "vitest";
import { ClaudeCodeRuntime } from "./runtime.js";

const image = `sha256:${"a".repeat(64)}`;
const task: AgentTask = {
  runId: "run-1",
  stage: "implementation",
  model: "anthropic/claude-opus-5-5",
  modelEndpoint: "http://nightmill-egress:3128/model/x",
  prompt: "Add the button.",
  principles: [],
  organizationPrinciples: [],
  organizationSkills: [],
  feedback: [],
  mcpServers: [],
  workspace: "/workspace",
};

describe("ClaudeCodeRuntime, by the agent contract", () => {
  const runtime = new ClaudeCodeRuntime({ image });

  it("starts the image's harness with the task and its settings, never the image", () => {
    const invocation = runtime.invocation(task);
    expect(invocation.image).toBe(image);
    expect(invocation.command).toEqual(["nightmill-harness", "claude-code"]);
    expect(invocation.env).toEqual({
      [AGENT_TASK_VARIABLE]: "/home/nightmill/.nightmill/task.json",
    });
    expect(invocation.egress).toEqual([]);
    const file = AgentTaskFileSchema.parse(JSON.parse(invocation.files.at(-1)?.content ?? ""));
    expect(file).toMatchObject({
      contract: 1,
      agent: "claude-code",
      home: "/home/nightmill",
      task,
    });
    expect(file.settings).not.toHaveProperty("image");
    expect(file.settings).toHaveProperty("gitAuthor");
  });

  it("takes the models its CLI takes", () => {
    expect(runtime.supports?.("anthropic/claude-opus-5-5")).toBe(true);
    expect(runtime.supports?.("openai/gpt-5.5")).toBe(false);
  });

  it("reads the harness's events, and what the CLI wrote in runs from before", () => {
    expect(runtime.parseLine('{"type":"message","text":"Done."}')).toEqual([
      { type: "message", text: "Done." },
    ]);
    expect(runtime.parseLine("not json")).toEqual(expect.any(Array));
  });
});
