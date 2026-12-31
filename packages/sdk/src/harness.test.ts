import path from "node:path";
import { Ajv2020 } from "ajv/dist/2020.js";
import { describe, expect, it } from "vitest";
import type { z } from "zod";
import type { AgentEvent, AgentTask } from "./agent.js";
import {
  AGENT_CONTRACT,
  AGENT_TASK_VARIABLE,
  type AgentEventSchema,
  AgentTaskFileSchema,
  type AgentTaskSchema,
  agentContractSchemas,
  ContractRuntime,
  parseContractLine,
} from "./harness.js";
import { checkRunSpec } from "./run-spec.js";

const repoRoot = path.resolve(import.meta.dirname, "../../..");

// Whatever nightmill writes, the schemas take; and the events they take are nightmill's.
const taskIn = (task: AgentTask): z.input<typeof AgentTaskSchema> => task;
const eventIn = (event: AgentEvent): z.input<typeof AgentEventSchema> => event;
void [taskIn, eventIn];

const task: AgentTask = {
  runId: "run-1",
  stage: "implementation",
  model: "anthropic/claude-opus-5-5",
  modelEndpoint: "http://nightmill-egress:3128/model/anthropic",
  prompt: "Add the button.",
  principles: [],
  organizationPrinciples: [{ name: "small", text: "Keep changes small." }],
  organizationSkills: [],
  feedback: [],
  mcpServers: [],
  workspace: "/workspace",
};

const runtime = (legacy?: (line: string) => AgentEvent[]) =>
  new ContractRuntime({
    image: `sha256:${"1".repeat(64)}`,
    agent: "custom",
    command: ["nightmill-agent"],
    home: "/home/nightmill",
    settings: { tone: "brief" },
    supports: (model) => model.startsWith("anthropic/"),
    ...(legacy && { legacy }),
  });

describe("the agent contract", () => {
  it("puts the task into one file in the home directory, and names it", () => {
    const invocation = runtime().invocation(task);
    expect(invocation).toMatchObject({
      image: `sha256:${"1".repeat(64)}`,
      command: ["nightmill-agent"],
      env: { [AGENT_TASK_VARIABLE]: "/home/nightmill/.nightmill/task.json" },
      egress: [],
    });
    // The organization's principle beside it, and the task.
    expect(invocation.files.map(({ path: where }) => where)).toEqual([
      "/home/nightmill/.nightmill/principles/small.md",
      "/home/nightmill/.nightmill/task.json",
    ]);
    expect(invocation.files[0]?.content).toBe("Keep changes small.\n");
    const file = AgentTaskFileSchema.parse(JSON.parse(invocation.files.at(-1)?.content ?? ""));
    expect(file).toEqual({
      contract: AGENT_CONTRACT,
      agent: "custom",
      home: "/home/nightmill",
      settings: { tone: "brief" },
      brief: expect.any(String),
      task,
    });
    // The whole prompt, as nightmill's own agents read it.
    expect(file.brief).toContain("Add the button.");
    expect(file.brief).toContain(
      "- `/home/nightmill/.nightmill/principles/small.md` (your organization's)",
    );
    expect(file.brief).toContain("## How to work");
  });

  it("meets the run checks, which still read everything the task carries", () => {
    const spec = (prompt: string) => {
      const invocation = runtime().invocation({ ...task, prompt });
      return checkRunSpec({
        runId: "run-1",
        image: invocation.image,
        command: invocation.command,
        env: invocation.env,
        files: invocation.files,
        egress: [],
        models: ["anthropic"],
        mcp: [],
        about: {
          project: "shop",
          stage: "implementation",
          agent: "a",
          model: task.model,
          task: "",
        },
        isolation: "gvisor",
        limits: { cpus: 1, memoryMb: 512, pids: 100, timeoutSeconds: 60 },
        workspace: { bundle: "/srv/bundle", path: "/workspace", branch: "nightmill/1" },
      });
    };
    expect(spec("Add the button.")).toEqual([]);
    expect(spec(`Use ghp_${"a".repeat(36)}`)).toEqual([
      { field: "files[1].content", message: "contains what looks like a GitHub token" },
    ]);
  });

  it("reads the contract's events, and keeps other lines in the log", () => {
    const agent = runtime();
    expect(agent.parseLine('{"type":"message","text":"Done."}')).toEqual([
      { type: "message", text: "Done." },
    ]);
    expect(
      agent.parseLine(
        '{"type":"usage","model":"anthropic/claude-opus-5-5","inputTokens":10,"outputTokens":2}',
      ),
    ).toEqual([
      { type: "usage", model: "anthropic/claude-opus-5-5", inputTokens: 10, outputTokens: 2 },
    ]);
    expect(agent.parseLine('{"type":"result","outcome":"succeeded","summary":"ok"}')).toEqual([
      { type: "result", outcome: "succeeded", summary: "ok" },
    ]);
    expect(agent.parseLine("npm warn something")).toEqual([
      { type: "log", text: "npm warn something" },
    ]);
    expect(agent.parseLine("   ")).toEqual([]);
    expect(agent.supports?.("openai/gpt-5")).toBe(false);
  });

  it("takes a line that only looks like an event for an ordinary one", () => {
    // Such as the stream of a CLI, whose `result` has other fields.
    expect(parseContractLine('{"type":"result","subtype":"success","result":"ok"}')).toBe(
      undefined,
    );
    expect(
      parseContractLine('{"type":"usage","model":"m","inputTokens":-1,"outputTokens":0}'),
    ).toBe(undefined);
    expect(parseContractLine('{"type":"message"')).toBe(undefined);
    expect(parseContractLine("[1,2]")).toBe(undefined);
  });

  it("reads the lines of older runs as the agent's CLI wrote them", () => {
    const agent = runtime((line) => [{ type: "message", text: `old: ${line}` }]);
    expect(agent.parseLine('{"type":"assistant"}')).toEqual([
      { type: "message", text: 'old: {"type":"assistant"}' },
    ]);
    expect(agent.parseLine('{"type":"log","text":"new"}')).toEqual([{ type: "log", text: "new" }]);
  });
});

describe("the contract's JSON Schemas", () => {
  const { task: taskSchema, event: eventSchema } = agentContractSchemas();

  it("are committed under schemas/ (run `pnpm schema:update` after changes)", async () => {
    await expect(`${JSON.stringify(taskSchema, null, 2)}\n`).toMatchFileSnapshot(
      path.join(repoRoot, "schemas/agent-task.schema.json"),
    );
    await expect(`${JSON.stringify(eventSchema, null, 2)}\n`).toMatchFileSnapshot(
      path.join(repoRoot, "schemas/agent-event.schema.json"),
    );
  });

  it("accept what nightmill writes and reads", () => {
    const ajv = new Ajv2020({ strict: false, allErrors: true });
    const file = JSON.parse(runtime().invocation(task).files.at(-1)?.content ?? "");
    expect(ajv.validate(taskSchema, file), JSON.stringify(ajv.errors)).toBe(true);
    for (const event of [
      { type: "message", text: "x" },
      { type: "tool", name: "Bash", input: { command: "ls" } },
      { type: "result", outcome: "failed", summary: "no" },
    ]) {
      expect(ajv.validate(eventSchema, event), JSON.stringify(ajv.errors)).toBe(true);
    }
    expect(ajv.validate(eventSchema, { type: "message", text: "x", more: 1 })).toBe(false);
  });
});
