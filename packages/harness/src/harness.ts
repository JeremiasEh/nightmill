/**
 * `nightmill-harness <agent>`: runs one of nightmill's own agents inside its
 * image, by the agent contract. It reads the task nightmill wrote, sets up the
 * agent's CLI as that agent's plugin describes (its configuration files, its
 * prompt, its environment), starts it, and turns each line of the CLI's output
 * into nightmill's events. It ends as the CLI ends, and passes SIGTERM on.
 *
 * Agents of others need none of this: any program that reads the task and
 * writes the events will do.
 */
import { type ChildProcess, spawn as spawnProcess } from "node:child_process";
import { chmod, mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { createInterface } from "node:readline";
import { ClaudeCodeCli } from "@nightmill/agent-claude-code";
import { CodexCli } from "@nightmill/agent-codex";
import { GeminiCliCli } from "@nightmill/agent-gemini-cli";
import { OpenCodeCli } from "@nightmill/agent-opencode";
import {
  AGENT_CONTRACT,
  AGENT_TASK_VARIABLE,
  type AgentEvent,
  AgentEventSchema,
  type AgentInvocation,
  type AgentTask,
  AgentTaskFileSchema,
} from "@nightmill/sdk";

/** An agent's CLI, as its plugin describes it: how to start it, and how to read it. */
export interface Cli {
  invocation(task: AgentTask): AgentInvocation;
  parseLine(line: string): AgentEvent[];
}

/**
 * The plugins' descriptions take the image, which here is the one this runs
 * in: whatever stands there is never used.
 */
const THIS_IMAGE = `sha256:${"0".repeat(64)}`;

/** nightmill's own agents, by the name nightmill gives them. */
export const CLIS: Record<string, (settings: Record<string, unknown>) => Cli> = {
  "claude-code": (settings) => new ClaudeCodeCli({ ...settings, image: THIS_IMAGE }),
  codex: (settings) => new CodexCli({ ...settings, image: THIS_IMAGE }),
  "gemini-cli": (settings) => new GeminiCliCli({ ...settings, image: THIS_IMAGE }),
  opencode: (settings) => new OpenCodeCli({ ...settings, image: THIS_IMAGE }),
};

export interface HarnessIo {
  env: Record<string, string | undefined>;
  /** One event per line. */
  write(line: string): void;
  /** Why the harness could not start the CLI; for the run's log. */
  error(text: string): void;
  spawn?: typeof spawnProcess;
  /** Called with a function that stops the CLI, for SIGTERM. */
  onStop?(stop: () => void): void;
}

/** Thrown for what nightmill or an administrator must fix; the CLI never started. */
export class HarnessError extends Error {}

/** Reads and checks the task file. */
export async function readTask(env: Record<string, string | undefined>) {
  const path = env[AGENT_TASK_VARIABLE];
  if (!path) throw new HarnessError(`${AGENT_TASK_VARIABLE} is not set: nightmill starts this`);
  let value: unknown;
  try {
    value = JSON.parse(await readFile(path, "utf8"));
  } catch (error) {
    throw new HarnessError(`cannot read the task at ${path}: ${(error as Error).message}`);
  }
  const contract = (value as { contract?: unknown } | null)?.contract;
  if (contract !== AGENT_CONTRACT) {
    throw new HarnessError(
      `the task is for contract ${String(contract)}, and this image speaks contract ${AGENT_CONTRACT}: use the agent images of the same release as the server`,
    );
  }
  const parsed = AgentTaskFileSchema.safeParse(value);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    throw new HarnessError(
      `the task is not valid: ${issue?.path.join(".") || "it"} ${issue?.message ?? ""}`.trim(),
    );
  }
  return parsed.data;
}

/** Longest text of an event, a little below the contract's limit. */
const MOST = 999_000;

/**
 * The event as the contract allows it: a text too long for it is cut, and
 * anything else it would not take becomes a note, so that nightmill never
 * mistakes the line for something else.
 */
export function fit(event: AgentEvent): AgentEvent {
  const cut = (text: string) => (text.length > MOST ? `${text.slice(0, MOST)} […]` : text);
  const fitted =
    event.type === "message" || event.type === "log"
      ? { ...event, text: cut(event.text) }
      : event.type === "result"
        ? { ...event, summary: cut(event.summary) }
        : event;
  if (AgentEventSchema.safeParse(fitted).success) return fitted;
  return { type: "log", text: cut(`nightmill-harness: ${JSON.stringify(event)}`) };
}

/** Writes the CLI's files: only it may read them, as the runner writes the run's own. */
async function writeFiles(files: AgentInvocation["files"]): Promise<void> {
  for (const file of files) {
    await mkdir(dirname(file.path), { recursive: true, mode: 0o700 });
    await writeFile(file.path, file.content, { mode: 0o600 });
    await chmod(file.path, 0o600);
  }
}

/** Runs the agent of that name with the task; resolves to the exit code. */
export async function runHarness(agent: string | undefined, io: HarnessIo): Promise<number> {
  let cli: Cli;
  let invocation: AgentInvocation;
  try {
    const file = await readTask(io.env);
    const name = agent ?? file.agent;
    const make = CLIS[name];
    if (make === undefined) {
      throw new HarnessError(
        `this image has no agent ${name}; it has ${Object.keys(CLIS).join(", ")}`,
      );
    }
    try {
      cli = make(file.settings);
    } catch (error) {
      throw new HarnessError(`the settings of ${name} are not valid: ${(error as Error).message}`);
    }
    invocation = cli.invocation(file.task as AgentTask);
    await writeFiles(invocation.files);
  } catch (error) {
    io.error(`nightmill-harness: ${(error as Error).message}`);
    return 2;
  }

  const [command, ...args] = invocation.command as [string, ...string[]];
  const child: ChildProcess = (io.spawn ?? spawnProcess)(command, args, {
    env: { ...io.env, ...invocation.env },
    stdio: ["ignore", "pipe", "inherit"],
  });
  io.onStop?.(() => child.kill("SIGTERM"));
  const exited = new Promise<number>((resolve) => {
    child.once("error", (error) => {
      io.error(`nightmill-harness: cannot start ${command}: ${error.message}`);
      resolve(127);
    });
    child.once("close", (code, signal) => {
      resolve(code ?? 128 + (signal === "SIGKILL" ? 9 : 15));
    });
  });
  if (child.stdout) {
    const lines = createInterface({ input: child.stdout, crlfDelay: Number.POSITIVE_INFINITY });
    for await (const line of lines) {
      for (const event of cli.parseLine(line)) io.write(JSON.stringify(fit(event)));
    }
  }
  return exited;
}
