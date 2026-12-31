/**
 * Starts each of nightmill's agent images the way the runner does (gVisor,
 * read-only root, uid 1000, no capabilities, no network), with a task as the
 * server writes it, and checks that the image's nightmill-harness sets up and
 * starts the agent's CLI. A stand-in on the PATH takes the CLI's place, since
 * there is no model to talk to. Needs:
 *
 * - NIGHTMILL_TEST_RUNTIME: the OCI runtime, such as `runsc`
 * - NIGHTMILL_TEST_AGENT_IMAGE, NIGHTMILL_TEST_OPENCODE_IMAGE,
 *   NIGHTMILL_TEST_CODEX_IMAGE, NIGHTMILL_TEST_GEMINI_CLI_IMAGE: the images
 *
 * Skipped when they are not set, except in CI.
 */
import { spawnSync } from "node:child_process";
import { ClaudeCodeRuntime } from "@nightmill/agent-claude-code";
import { CodexRuntime } from "@nightmill/agent-codex";
import { GeminiCliRuntime } from "@nightmill/agent-gemini-cli";
import { OpenCodeRuntime } from "@nightmill/agent-opencode";
import { type AgentRuntime, type AgentTask, parseContractLine } from "@nightmill/sdk";
import { describe, expect, it } from "vitest";

const runtime = process.env.NIGHTMILL_TEST_RUNTIME;
const pinned = `sha256:${"0".repeat(64)}`;
const IMAGES: [name: string, cli: string, variable: string, agent: AgentRuntime, model: string][] =
  [
    [
      "claude-code",
      "claude",
      "NIGHTMILL_TEST_AGENT_IMAGE",
      new ClaudeCodeRuntime({ image: pinned }),
      "anthropic/claude-haiku-5-5",
    ],
    [
      "opencode",
      "opencode",
      "NIGHTMILL_TEST_OPENCODE_IMAGE",
      new OpenCodeRuntime({ image: pinned }),
      "ollama/qwen3",
    ],
    [
      "codex",
      "codex",
      "NIGHTMILL_TEST_CODEX_IMAGE",
      new CodexRuntime({ image: pinned }),
      "openai/gpt-5.5",
    ],
    [
      "gemini-cli",
      "gemini",
      "NIGHTMILL_TEST_GEMINI_CLI_IMAGE",
      new GeminiCliRuntime({ image: pinned }),
      "vertex/google/gemini-2.5-pro",
    ],
  ];
const enabled = runtime !== undefined && IMAGES.every(([, , variable]) => process.env[variable]);

if (!enabled && process.env.CI) {
  throw new Error("set NIGHTMILL_TEST_RUNTIME and the agent images' variables in CI");
}

const task = (model: string): AgentTask => ({
  runId: "run-1",
  stage: "implementation",
  model,
  modelEndpoint: "http://nightmill-egress:3128/model/x",
  prompt: "Say hi.",
  principles: [],
  organizationPrinciples: [{ name: "small", text: "Keep it small." }],
  organizationSkills: [{ name: "notes", description: "Release notes", text: "Write them." }],
  feedback: [],
  mcpServers: [],
  workspace: "/tmp",
});

describe.skipIf(!enabled)("nightmill's agent images, by the agent contract", () => {
  it.each(IMAGES)(
    "%s: the harness starts %s with the task",
    (name, cli, variable, agent, model) => {
      const invocation = agent.invocation(task(model));
      const file = invocation.files.at(-1) as { path: string; content: string };
      // As the runner does: the task in the home directory, then the command.
      const stand = `#!/bin/sh\nwc -c >&2\necho "started $(basename "$0")" >&2\n`;
      const script = [
        'mkdir -p "$(dirname "$TASK_PATH")" /tmp/bin',
        'printf "%s" "$TASK" > "$TASK_PATH"',
        `printf '%s' '${stand}' > /tmp/bin/${cli} && chmod +x /tmp/bin/${cli}`,
        'exec "$@"',
      ].join(" && ");
      const result = spawnSync(
        "docker",
        [
          "run",
          "--rm",
          `--runtime=${runtime}`,
          "--read-only",
          "--user=1000:1000",
          "--cap-drop=ALL",
          "--security-opt=no-new-privileges:true",
          "--network=none",
          "--tmpfs=/tmp:rw,nosuid,nodev,exec,size=64m",
          "--tmpfs=/home/nightmill:rw,nosuid,nodev,size=64m,uid=1000,gid=1000",
          "--env=HOME=/home/nightmill",
          "--env=PATH=/tmp/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin",
          `--env=TASK=${file.content}`,
          `--env=TASK_PATH=${file.path}`,
          ...Object.entries(invocation.env).map(([key, value]) => `--env=${key}=${value}`),
          process.env[variable] as string,
          "/bin/sh",
          "-c",
          script,
          "sh",
          ...invocation.command,
        ],
        { encoding: "utf8" },
      );
      expect(result.stderr).toContain(`started ${cli}`);
      expect(result.status, result.stderr).toBe(0);
      // The prompt reached the CLI on its standard input.
      expect(Number(/^\s*(\d+)/m.exec(result.stderr)?.[1])).toBeGreaterThan(10);
      for (const line of result.stdout.split("\n").filter(Boolean)) {
        expect(parseContractLine(line), line).toBeDefined();
      }
      expect(name).toBeTruthy();
    },
  );

  it.each(IMAGES)("%s: the image speaks contract 1", (_name, _cli, variable) => {
    const result = spawnSync(
      "docker",
      [
        "run",
        "--rm",
        "--network=none",
        process.env[variable] as string,
        "nightmill-harness",
        "--version",
      ],
      { encoding: "utf8" },
    );
    expect(result.stdout).toBe("nightmill-harness, agent contract 1\n");
  });
});
