/**
 * Starts the agent image the way the runner does: gVisor, read-only root,
 * uid 1000, no capabilities, no network. Needs:
 *
 * - NIGHTMILL_TEST_RUNTIME: the OCI runtime, such as `runsc`
 * - NIGHTMILL_TEST_AGENT_IMAGE: id of an image built from `images/agent-claude-code`
 *
 * Skipped when they are not set, except in CI.
 */
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { ClaudeCodeRuntime } from "./runtime.js";

const runtime = process.env.NIGHTMILL_TEST_RUNTIME;
const image = process.env.NIGHTMILL_TEST_AGENT_IMAGE;
const enabled = runtime !== undefined && image !== undefined;

if (!enabled && process.env.CI) {
  throw new Error("set NIGHTMILL_TEST_RUNTIME and NIGHTMILL_TEST_AGENT_IMAGE in CI");
}

describe.skipIf(!enabled)("agent image", () => {
  const sandbox = (...command: string[]) =>
    execFileSync(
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
        "--tmpfs=/tmp:rw,nosuid,nodev,size=64m",
        "--tmpfs=/home/nightmill:rw,nosuid,nodev,size=64m,uid=1000,gid=1000",
        "--env=HOME=/home/nightmill",
        image as string,
        ...command,
      ],
      { encoding: "utf8" },
    );

  it("has the pinned Claude Code and the tools an agent needs", () => {
    const dockerfile = new URL("../../../images/agent-claude-code/Dockerfile", import.meta.url);
    const version = /ARG CLAUDE_CODE_VERSION=(\S+)/.exec(readFileSync(dockerfile, "utf8"))?.[1];
    const output = sandbox(
      "/bin/sh",
      "-c",
      "claude --version; git --version >/dev/null && rg --version >/dev/null && echo tools; id -u",
    );
    expect(output).toBe(`${version} (Claude Code)\ntools\n1000\n`);
  });

  it("starts the command of an invocation", () => {
    const invocation = new ClaudeCodeRuntime({ image: `sha256:${"0".repeat(64)}` }).invocation({
      runId: "run-1",
      stage: "implement",
      model: "anthropic/claude-haiku-5-5",
      modelEndpoint: "http://nightmill-egress:3128/model/anthropic",
      prompt: "x",
      principles: [],
      organizationPrinciples: [],
      organizationSkills: [],
      feedback: [],
      mcpServers: [],
      workspace: "/tmp",
    });
    // The same shell wrapper, with `--version` instead of a prompt run.
    const [shell, flag, script, promptFile] = invocation.command;
    const output = sandbox(
      shell as string,
      flag as string,
      `printf prompt > "$0" && ${script}`,
      promptFile?.replace("/home/nightmill/.nightmill", "/tmp") as string,
      "--version",
    );
    expect(output).toMatch(/\(Claude Code\)\n$/);
  });
});
