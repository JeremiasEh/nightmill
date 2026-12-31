import { chmod, mkdtemp, readFile, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { ClaudeCodeRuntime, parseStreamLine } from "@nightmill/agent-claude-code";
import {
  AGENT_TASK_VARIABLE,
  type AgentEvent,
  type AgentTask,
  parseContractLine,
} from "@nightmill/sdk";
import { beforeEach, describe, expect, it } from "vitest";
import { fit, runHarness } from "./harness.js";

const fixture = path.resolve(
  import.meta.dirname,
  "../../agent-claude-code/src/fixtures/stream-success.jsonl",
);

const task: AgentTask = {
  runId: "run-1",
  stage: "implementation",
  model: "anthropic/claude-haiku-5-5",
  modelEndpoint: "http://nightmill-egress:3128/model/anthropic",
  prompt: "Write hi to hi.txt.",
  principles: [],
  organizationPrinciples: [{ name: "small", text: "Keep it small." }],
  organizationSkills: [],
  feedback: [],
  mcpServers: [],
  workspace: "/workspace",
};

let home: string;
let bin: string;

/** A stand-in for the CLI on the PATH: a shell script. */
async function fakeCli(name: string, script: string) {
  const file = path.join(bin, name);
  await writeFile(file, `#!/bin/sh\n${script}\n`);
  await chmod(file, 0o755);
}

/** The task as the server writes it, for Claude Code. */
async function serverTask(changes: Record<string, unknown> = {}): Promise<string> {
  const invocation = new ClaudeCodeRuntime({
    image: `sha256:${"a".repeat(64)}`,
    home,
    maxBudgetUsd: 2,
  }).invocation(task);
  const file = invocation.files.at(-1) as { path: string; content: string };
  const content = { ...JSON.parse(file.content), ...changes };
  const where = path.join(home, ".nightmill", "task.json");
  await writeFile(where, JSON.stringify(content));
  expect(invocation.env[AGENT_TASK_VARIABLE]).toBe(where);
  return where;
}

async function harness(agent: string | undefined, env: Record<string, string> = {}) {
  const lines: string[] = [];
  const errors: string[] = [];
  const code = await runHarness(agent, {
    env: { PATH: `${bin}:${process.env.PATH}`, HOME: home, ...env },
    write: (line) => lines.push(line),
    error: (text) => errors.push(text),
  });
  return { code, lines, errors };
}

beforeEach(async () => {
  home = await mkdtemp(path.join(tmpdir(), "harness-home-"));
  bin = await mkdtemp(path.join(tmpdir(), "harness-bin-"));
  const { mkdir } = await import("node:fs/promises");
  await mkdir(path.join(home, ".nightmill"));
});

describe("nightmill-harness", () => {
  it("starts Claude Code as its plugin says, and reports what the stream says as events", async () => {
    // The stand-in keeps what it was given, and answers with a recorded stream.
    await fakeCli(
      "claude",
      `printf '%s\\n' "$@" > "$HOME/args"; cat > "$HOME/stdin"; env > "$HOME/env"; cat '${fixture}'`,
    );
    const where = await serverTask();
    const { code, lines, errors } = await harness("claude-code", {
      [AGENT_TASK_VARIABLE]: where,
    });
    expect(errors).toEqual([]);
    expect(code).toBe(0);

    // Every line is one of the contract's events: the same ones the stream itself makes.
    const events = lines.map((line) => parseContractLine(line));
    expect(events.every((event) => event !== undefined)).toBe(true);
    const expected = (await readFile(fixture, "utf8"))
      .split("\n")
      .flatMap((line) => parseStreamLine(line));
    expect(events.flat()).toEqual(expected);
    expect(events.flat().at(-1)).toMatchObject({ type: "result", outcome: "succeeded" });

    // The prompt on standard input, the settings on the command line, the endpoint in the environment.
    expect(await readFile(path.join(home, "stdin"), "utf8")).toContain("Write hi to hi.txt.");
    const args = (await readFile(path.join(home, "args"), "utf8")).split("\n");
    expect(args).toEqual(expect.arrayContaining(["--model", "claude-haiku-5-5", "2"]));
    const env = await readFile(path.join(home, "env"), "utf8");
    expect(env).toContain("ANTHROPIC_BASE_URL=http://nightmill-egress:3128/model/anthropic");
    expect(env).toContain("ANTHROPIC_API_KEY=nightmill-proxy-managed");

    // Its files, which only the run's user may read.
    const principle = path.join(home, ".nightmill", "principles", "small.md");
    expect(await readFile(principle, "utf8")).toBe("Keep it small.\n");
    expect((await stat(principle)).mode & 0o777).toBe(0o600);
  });

  it("ends as the CLI ends, with what it said until then", async () => {
    await fakeCli(
      "claude",
      `echo '{"type":"assistant","message":{"model":"m","content":[{"type":"text","text":"Trying."}]}}'; echo oops >&2; exit 3`,
    );
    const where = await serverTask();
    const { code, lines } = await harness(undefined, { [AGENT_TASK_VARIABLE]: where });
    expect(code).toBe(3);
    expect(lines.map((line) => parseContractLine(line)?.[0])).toEqual([
      { type: "message", text: "Trying." },
    ] satisfies AgentEvent[]);
  });

  it("refuses a task of another contract, without starting anything", async () => {
    await fakeCli("claude", `touch "$HOME/started"`);
    const where = await serverTask({ contract: 2 });
    const { code, errors } = await harness("claude-code", { [AGENT_TASK_VARIABLE]: where });
    expect(code).toBe(2);
    expect(errors.join("\n")).toContain("contract 2, and this image speaks contract 1");
    await expect(stat(path.join(home, "started"))).rejects.toThrow();
  });

  it("says what is missing: the task, the agent, its settings", async () => {
    expect((await harness("claude-code")).errors.join()).toContain("NIGHTMILL_TASK is not set");
    const where = await serverTask();
    const env = { [AGENT_TASK_VARIABLE]: where };
    expect((await harness("aider", env)).errors.join()).toContain(
      "has no agent aider; it has claude-code, codex, gemini-cli, opencode",
    );
    const bad = await serverTask({ settings: { credential: "password" } });
    const { code, errors } = await harness("claude-code", { [AGENT_TASK_VARIABLE]: bad });
    expect(code).toBe(2);
    expect(errors.join()).toContain("the settings of claude-code are not valid");
  });

  it("says when the CLI is not there", async () => {
    const where = await serverTask();
    // The shell starts, and does not find it.
    const { code } = await harness("claude-code", { [AGENT_TASK_VARIABLE]: where, PATH: bin });
    expect(code).toBe(127);
  });
});

describe("an event the contract would not take", () => {
  it("is cut to its limit, or becomes a note", () => {
    const long = fit({ type: "message", text: "x".repeat(2_000_000) });
    expect(long.type === "message" && long.text.length).toBeLessThan(1_000_000);
    expect(fit({ type: "tool", name: "", input: {} })).toEqual({
      type: "log",
      text: 'nightmill-harness: {"type":"tool","name":"","input":{}}',
    });
    expect(fit({ type: "log", text: "fine" })).toEqual({ type: "log", text: "fine" });
  });
});
