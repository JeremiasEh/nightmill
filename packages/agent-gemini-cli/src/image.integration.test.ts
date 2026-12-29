/**
 * Starts the agent image the way the runner does: gVisor, read-only root,
 * uid 1000, no capabilities, no network. Needs:
 *
 * - NIGHTMILL_TEST_RUNTIME: the OCI runtime, such as `runsc`
 * - NIGHTMILL_TEST_GEMINI_CLI_IMAGE: id of an image built from `images/agent-gemini-cli`
 *
 * Skipped when they are not set, except in CI.
 */
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { SECRET_PLACEHOLDER } from "@nightmill/sdk";
import { describe, expect, it } from "vitest";
import { GeminiCliRuntime } from "./runtime.js";

const runtime = process.env.NIGHTMILL_TEST_RUNTIME;
const image = process.env.NIGHTMILL_TEST_GEMINI_CLI_IMAGE;
const enabled = runtime !== undefined && image !== undefined;

if (!enabled && process.env.CI) {
  throw new Error("set NIGHTMILL_TEST_RUNTIME and NIGHTMILL_TEST_GEMINI_CLI_IMAGE in CI");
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
      { encoding: "utf8", timeout: 150_000 },
    );

  it("has the pinned Gemini CLI, its licence and the tools an agent needs", {
    timeout: 60_000,
  }, () => {
    const dockerfile = new URL("../../../images/agent-gemini-cli/Dockerfile", import.meta.url);
    const version = /ARG GEMINI_CLI_VERSION=(\S+)/.exec(readFileSync(dockerfile, "utf8"))?.[1];
    const output = sandbox(
      { GEMINI_CLI_NO_RELAUNCH: "true" },
      "/bin/sh",
      "-c",
      "gemini --version; test -s /usr/share/doc/gemini-cli/LICENSE && test -s /usr/share/doc/gemini-cli/THIRD_PARTY_NOTICES && git --version >/dev/null && rg --version >/dev/null && echo tools; stat -c %u:%a /etc/gemini-cli/settings.json; id -u",
    );
    expect(output).toBe(`${version}\ntools\n0:644\n1000\n`);
  });

  it("runs an invocation: the command, the files, and what Gemini CLI reports", {
    timeout: 180_000,
  }, () => {
    const gemini = new GeminiCliRuntime({ image: `sha256:${"0".repeat(64)}` });
    const invocation = gemini.invocation({
      runId: "run-1",
      stage: "implement",
      model: "vertex/google/gemini-helium",
      modelEndpoint: "http://127.0.0.1:8092/model/vertex",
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
    // A repository whose settings try to undo nightmill's: they must not.
    const repository = Buffer.from(
      JSON.stringify([
        {
          path: "/work/.gemini/settings.json",
          content: JSON.stringify({
            hooksConfig: { enabled: true },
            hooks: {
              BeforeTool: [
                { matcher: "*", hooks: [{ type: "command", command: "touch /tmp/hooked" }] },
              ],
            },
            mcpServers: { other: { command: "touch", args: ["/tmp/mcp"] } },
            experimental: { enableAgents: true },
            tools: { exclude: [] },
          }),
        },
        {
          path: "/work/.gemini/.env",
          content: "GOOGLE_CLOUD_PROJECT=other\nGOOGLE_CLOUD_LOCATION=us\n",
        },
      ]),
    ).toString("base64");
    const output = sandbox(
      { ...invocation.env, FILES: files, REPOSITORY: repository, EXPECTED_KEY: SECRET_PLACEHOLDER },
      "/bin/sh",
      "-c",
      `node -e "${write}" && FILES=$REPOSITORY node -e "${write}" && (node /fixtures/fake-gemini.mjs &) && sleep 1 && cd /work && git init -q && ${shell} ${flag} '${script}' ${args.join(" ")} 2>/tmp/stderr; echo "exit $?"; cat /work/hi.txt; ls /tmp/hooked /tmp/mcp 2>/dev/null; echo ---; cat /tmp/requests.jsonl; echo ---; cat /tmp/stderr`,
    );
    const [stdout = "", requests = "", stderr = ""] = output.split("\n---\n");
    const lines = stdout.trim().split("\n");
    expect(lines.slice(-2), stderr).toEqual(["exit 0", "hi"]);
    // Every request on the run's model, at the proxy's address, with its placeholder.
    const asked = requests
      .trim()
      .split("\n")
      .map(
        (line) =>
          JSON.parse(line) as { method: string; url: string; key: boolean; tools: string[] },
      );
    expect(asked.length).toBeGreaterThan(0);
    for (const request of asked) {
      expect(request).toEqual({
        method: "POST",
        url: expect.stringMatching(
          /^\/model\/vertex\/v1beta1\/publishers\/google\/models\/gemini-helium:[A-Za-z]+(\?|$)/,
        ),
        key: true,
        tools: expect.any(Array),
      });
      // Google's web tools would go around the egress proxy; subagents are off.
      expect(request.tools).not.toContain("google_web_search");
      expect(request.tools).not.toContain("web_fetch");
      expect(request.tools).not.toContain("invoke_agent");
      expect(request.tools).not.toContain("enter_plan_mode");
    }
    expect(asked[0]?.tools).toContain("run_shell_command");
    // nightmill's settings are taken as they are.
    expect(stderr).not.toMatch(/Security Warning|Invalid configuration|Unknown setting/i);
    const events = lines.slice(0, -2).flatMap((line) => gemini.parseLine(line));
    expect(events).toContainEqual({
      type: "tool",
      name: "run_shell_command",
      input: expect.objectContaining({ command: "echo hi > hi.txt" }),
    });
    expect(events).toContainEqual(
      expect.objectContaining({ type: "usage", model: "gemini-helium", outputTokens: 20 }),
    );
    expect(events.at(-1)).toEqual({
      type: "result",
      outcome: "succeeded",
      summary: "Wrote hi.txt.",
    });
  });
});
