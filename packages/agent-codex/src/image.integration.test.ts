/**
 * Starts the agent image the way the runner does: gVisor, read-only root,
 * uid 1000, no capabilities, no network. Needs:
 *
 * - NIGHTMILL_TEST_RUNTIME: the OCI runtime, such as `runsc`
 * - NIGHTMILL_TEST_CODEX_IMAGE: id of an image built from `images/agent-codex`
 *
 * Skipped when they are not set, except in CI.
 */
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { SECRET_PLACEHOLDER } from "@nightmill/sdk";
import { describe, expect, it } from "vitest";
import { CodexRuntime } from "./runtime.js";

const runtime = process.env.NIGHTMILL_TEST_RUNTIME;
const image = process.env.NIGHTMILL_TEST_CODEX_IMAGE;
const enabled = runtime !== undefined && image !== undefined;

if (!enabled && process.env.CI) {
  throw new Error("set NIGHTMILL_TEST_RUNTIME and NIGHTMILL_TEST_CODEX_IMAGE in CI");
}

describe.skipIf(!enabled)("agent image", () => {
  const sandbox = (env: Record<string, string>, ...command: string[]) =>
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
        "--tmpfs=/home/nightmill:rw,nosuid,nodev,exec,size=256m,uid=1000,gid=1000",
        "--tmpfs=/work:rw,nosuid,nodev,size=64m,uid=1000,gid=1000",
        `--volume=${fileURLToPath(new URL("fixtures", import.meta.url))}:/fixtures:ro`,
        "--env=HOME=/home/nightmill",
        ...Object.entries(env).map(([name, value]) => `--env=${name}=${value}`),
        image as string,
        ...command,
      ],
      { encoding: "utf8", timeout: 120_000 },
    );

  it("has the pinned Codex and the tools an agent needs", { timeout: 60_000 }, () => {
    const dockerfile = new URL("../../../images/agent-codex/Dockerfile", import.meta.url);
    const version = /ARG CODEX_VERSION=(\S+)/.exec(readFileSync(dockerfile, "utf8"))?.[1];
    const output = sandbox(
      {},
      "/bin/sh",
      "-c",
      "codex --version; git --version >/dev/null && rg --version >/dev/null && echo tools; id -u",
    );
    expect(output).toBe(`codex-cli ${version}\ntools\n1000\n`);
  });

  it("runs an invocation: the command, the files, and what Codex reports", {
    timeout: 150_000,
  }, () => {
    const codex = new CodexRuntime({ image: `sha256:${"0".repeat(64)}` });
    const invocation = codex.invocation({
      runId: "run-1",
      stage: "implement",
      model: "openai/gpt-5.5",
      modelEndpoint: "http://127.0.0.1:8091/v1",
      prompt: "Write hi.txt.",
      principles: [],
      organizationPrinciples: [{ name: "security", text: "No secrets in code." }],
      organizationSkills: [{ name: "release", description: "How we release", text: "Tag it." }],
      feedback: [],
      mcpServers: [],
      workspace: "/work",
    });
    // What the runner does: write the files, then start the command; with the test's model.
    const files = Buffer.from(JSON.stringify(invocation.files)).toString("base64");
    const write =
      "const fs=require('fs'),path=require('path');" +
      "for(const f of JSON.parse(Buffer.from(process.env.FILES,'base64'))){" +
      "fs.mkdirSync(path.dirname(f.path),{recursive:true});fs.writeFileSync(f.path,f.content)}";
    const [shell, flag, script, ...args] = invocation.command;
    const output = sandbox(
      { ...invocation.env, FILES: files, EXPECTED_KEY: SECRET_PLACEHOLDER },
      "/bin/sh",
      "-c",
      `node -e "${write}" && (node /fixtures/fake-responses.mjs &) && sleep 1 && cd /work && git init -q && ${shell} ${flag} '${script}' ${args.join(" ")} && cat /work/hi.txt`,
    );
    const lines = output.trim().split("\n");
    expect(lines.at(-1)).toBe("hi");
    const events = lines.slice(0, -1).flatMap((line) => codex.parseLine(line));
    expect(events).toContainEqual({
      type: "tool",
      name: "shell",
      input: { command: expect.stringContaining("echo hi > hi.txt") },
    });
    expect(events.at(-1)).toEqual({
      type: "result",
      outcome: "succeeded",
      summary: "Wrote hi.txt.",
    });
    expect(events).toContainEqual(
      expect.objectContaining({ type: "usage", inputTokens: 200, outputTokens: 20 }),
    );
  });
});
