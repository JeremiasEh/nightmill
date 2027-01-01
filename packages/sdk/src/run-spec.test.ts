import { describe, expect, it } from "vitest";
import { modelEndpoint, modelInLists } from "./egress.js";
import { checkRunSpec, SECRET_PLACEHOLDER } from "./run-spec.js";
import type { RunSpec } from "./runner.js";

const valid: RunSpec = {
  runId: "run_01J.abc-1",
  image: `ghcr.io/nightmill/agent-claude-code@sha256:${"0123456789abcdef".repeat(4)}`,
  command: ["claude", "-p", "Implement the ticket"],
  env: {
    ANTHROPIC_BASE_URL: modelEndpoint("anthropic"),
    ANTHROPIC_API_KEY: SECRET_PLACEHOLDER,
  },
  files: [{ path: "/home/agent/.claude/settings.json", content: "{}" }],
  workspace: {
    bundle: "object://runs/run_01/input.bundle",
    branch: "nightmill/t-1",
    path: "/work",
  },
  egress: ["registry.npmjs.org", "*.pythonhosted.org"],
  models: ["anthropic"],
  mcp: [],
  about: { project: "shop", stage: "build", agent: "developer", model: "a/b", task: "" },
  isolation: "gvisor",
  limits: { cpus: 1.5, memoryMb: 2048, pids: 512, timeoutSeconds: 3600 },
};

function with_(changes: Partial<RunSpec>): RunSpec {
  return { ...valid, ...changes };
}

function fields(spec: RunSpec, allowInsecure = false): string[] {
  return checkRunSpec(spec, { allowInsecure }).map((problem) => problem.field);
}

describe("checkRunSpec", () => {
  it("takes a registry login only for the registry of the image, sealed", () => {
    const sealed = { v: 1 as const, key: "k", nonce: "n", data: "d" };
    const image = `registry.example.com/agent@sha256:${"a".repeat(64)}`;
    const login = { registry: "registry.example.com", username: "bot", password: sealed };
    expect(checkRunSpec({ ...valid, image, registryLogin: login })).toEqual([]);
    expect(
      checkRunSpec({ ...valid, image, registryLogin: { ...login, registry: "evil.example" } }),
    ).toEqual([{ field: "registryLogin.registry", message: "must be the registry of the image" }]);
    expect(
      checkRunSpec({
        ...valid,
        image,
        registryLogin: { ...login, username: "a b", password: "plain" as never },
      }).map(({ field }) => field),
    ).toEqual(["registryLogin.username", "registryLogin.password"]);
  });

  it("accepts a hardened spec", () => {
    expect(checkRunSpec(valid)).toEqual([]);
  });

  it("requires images pinned by digest", () => {
    expect(fields(with_({ image: "ghcr.io/nightmill/agent:latest" }))).toEqual(["image"]);
    expect(fields(with_({ image: `sha256:${"f".repeat(64)}` }))).toEqual([]);
    expect(fields(with_({ image: `agent@sha256:${"F".repeat(64)}` }))).toEqual(["image"]);
  });

  it("allows a plain container only in development mode", () => {
    const spec = with_({ isolation: "container-insecure" });
    expect(fields(spec)).toEqual(["isolation"]);
    expect(fields(spec, true)).toEqual([]);
  });

  it("requires positive limits", () => {
    const spec = with_({ limits: { cpus: 0, memoryMb: 1.5, pids: -1, timeoutSeconds: Infinity } });
    expect(fields(spec)).toEqual([
      "limits.cpus",
      "limits.memoryMb",
      "limits.pids",
      "limits.timeoutSeconds",
    ]);
  });

  it("checks the models a run may call", () => {
    expect(
      fields(with_({ allowedModels: [["anthropic/claude-*", "openai/gpt-x"], ["anthropic/*"]] })),
    ).toEqual([]);
    expect(fields(with_({ allowedModels: [["anthropic/*/x", "claude-opus", "a/b c"]] }))).toEqual([
      "allowedModels[0][0]",
      "allowedModels[0][1]",
      "allowedModels[0][2]",
    ]);
    expect(modelInLists("a/claude-opus", [["a/claude-*"], ["a/claude-opus"]])).toBe(true);
    expect(modelInLists("a/claude-haiku", [["a/claude-*"], ["a/claude-opus"]])).toBe(false);
    expect(modelInLists("a/anything", [[]])).toBe(true);
  });

  it("checks ids, commands and paths", () => {
    expect(fields(with_({ runId: "../escape" }))).toEqual(["runId"]);
    expect(fields(with_({ command: [] }))).toEqual(["command"]);
    expect(
      fields(with_({ workspace: { ...valid.workspace, path: "/work/../etc", branch: "" } })),
    ).toEqual(["workspace.path", "workspace.branch"]);
    expect(fields(with_({ files: [{ path: "relative.txt", content: "" }] }))).toEqual([
      "files[0].path",
    ]);
  });

  it("accepts only plain branch names", () => {
    const branch = (name: string) =>
      fields(with_({ workspace: { ...valid.workspace, branch: name } }));
    expect(branch("nightmill/ticket-12")).toEqual([]);
    expect(branch("feature/a.b_c")).toEqual([]);
    for (const name of [
      "-x",
      "a//b",
      "a/",
      "/a",
      "a..b",
      "a.lock",
      "a b",
      "a~1",
      "a:b",
      "a\\b",
      "a.",
      ".a",
      "a/.b",
    ]) {
      expect(branch(name), name).toEqual(["workspace.branch"]);
    }
  });

  it("accepts only bare hostnames as egress", () => {
    const egress = [
      "api.github.com",
      "*.github.com",
      "https://example.com",
      "example.com:443",
      "*",
      "**.example.com",
      "Example.com",
      "example.com/path",
    ];
    expect(fields(with_({ egress }))).toEqual([
      "egress[2]",
      "egress[3]",
      "egress[4]",
      "egress[5]",
      "egress[6]",
      "egress[7]",
    ]);
  });

  it("accepts only provider names as models", () => {
    const models = ["anthropic", "open-ai", "Anthropic", "anthropic/claude", "", "-x"];
    expect(fields(with_({ models }))).toEqual(["models[2]", "models[3]", "models[4]", "models[5]"]);
  });

  it("rejects credential-like variable names unless they hold the placeholder or a switch", () => {
    const env = {
      GITHUB_TOKEN: "abc",
      NPM_CONFIG__AUTH: "abc",
      DB_PASSWORD: "abc",
      SKIP_AUTH: "yes",
      ANTHROPIC_AUTH_TOKEN: SECRET_PLACEHOLDER,
      CLAUDE_CODE_SKIP_BEDROCK_AUTH: "1",
      USE_TOKEN: "true",
      GIT_AUTHOR_NAME: "nightmill",
      TOKENIZERS_PARALLELISM: "false",
    };
    expect(fields(with_({ env }))).toEqual([
      "env.GITHUB_TOKEN",
      "env.NPM_CONFIG__AUTH",
      "env.DB_PASSWORD",
      "env.SKIP_AUTH",
    ]);
  });

  it("finds credentials in values, arguments and files without repeating them", () => {
    const githubToken = `ghs_${"A1b2C3d4E5".repeat(4)}`;
    const anthropicKey = `sk-ant-api03-${"x".repeat(40)}`;
    const problems = checkRunSpec(
      with_({
        env: { EXTRA_HEADER: `Bearer ${githubToken}` },
        command: ["git", "clone", "https://user:hunter2@example.com/repo.git"],
        files: [
          { path: "/home/agent/.npmrc", content: `key=${anthropicKey}` },
          { path: "/home/agent/id", content: "-----BEGIN OPENSSH PRIVATE KEY-----\n..." },
        ],
      }),
    );
    expect(problems).toEqual([
      { field: "env.EXTRA_HEADER", message: "contains what looks like a GitHub token" },
      { field: "command[2]", message: "contains what looks like a password in URL" },
      { field: "files[0].content", message: "contains what looks like an API key (sk-…)" },
      { field: "files[1].content", message: "contains what looks like a private key" },
    ]);
    const text = JSON.stringify(problems);
    expect(text).not.toContain(githubToken);
    expect(text).not.toContain(anthropicKey);
    expect(text).not.toContain("hunter2");
  });
});
