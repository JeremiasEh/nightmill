import { posix } from "node:path";
import {
  type AgentEvent,
  type AgentInvocation,
  type AgentRuntime,
  type AgentTask,
  buildPrompt,
  SECRET_PLACEHOLDER,
  skillFile,
} from "@nightmill/sdk";
import { z } from "zod";
import { parseStreamLine } from "./stream.js";

const PINNED_IMAGE = /^(?:[^\s@]+@)?sha256:[0-9a-f]{64}$/;

export const ClaudeCodeSettings = z.strictObject({
  /** Image with Claude Code, built from `images/agent-claude-code`, pinned by digest. */
  image: z.string().regex(PINNED_IMAGE, "pin the image by digest"),
  /**
   * How the egress proxy authenticates: an API key, or a subscription token
   * (`oauth`). Must match the proxy's setting for `anthropic`; Claude Code
   * sends different headers for each.
   */
  credential: z.enum(["api-key", "oauth"]).default("api-key"),
  /** The run user's home, as set by the runner. */
  home: z.string().startsWith("/").default("/home/nightmill"),
  /** Author of the agent's commits. */
  gitAuthor: z
    .strictObject({ name: z.string().min(1), email: z.string().min(3) })
    .default({ name: "nightmill", email: "nightmill@users.noreply.localhost" }),
  /** Stops the run when Claude Code has spent this much on the model. */
  maxBudgetUsd: z.number().positive().optional(),
  /**
   * Which API each provider of the egress proxy is, by its name: `anthropic`,
   * `bedrock` or `vertex`. Providers of those names are that by default.
   */
  apis: z
    .record(z.string().regex(/^[a-z][a-z0-9-]*$/), z.enum(["anthropic", "bedrock", "vertex"]))
    .default({}),
  /**
   * The small model Claude Code uses on the side, such as for titles, as the
   * provider names it. Set it on Bedrock and Vertex, where Claude Code would
   * otherwise guess one that your account may not have.
   */
  smallModel: z.string().min(1).optional(),
});
export type ClaudeCodeSettings = z.infer<typeof ClaudeCodeSettings>;
export type ClaudeCodeSettingsInput = z.input<typeof ClaudeCodeSettings>;

type Api = "anthropic" | "bedrock" | "vertex";
const APIS: readonly string[] = ["anthropic", "bedrock", "vertex"];

/**
 * `anthropic/claude-opus-5-5` → Anthropic's API and `claude-opus-5-5`. A
 * model of Bedrock may have slashes of its own, as an ARN has.
 */
function modelOf(model: string, apis: Record<string, Api>): { api: Api; name: string } {
  const [provider = "", ...rest] = model.split("/");
  const name = rest.join("/");
  const api = apis[provider] ?? (APIS.includes(provider) ? (provider as Api) : undefined);
  if (api === undefined || !name || (api !== "bedrock" && rest.length > 1)) {
    throw new Error(
      `Claude Code needs a model of Anthropic's API, Bedrock or Vertex, such as \`anthropic/<model>\`, not \`${model}\``,
    );
  }
  return { api, name };
}

/**
 * Claude Code's settings for each API. It authenticates to none of them: the
 * proxy does, so Bedrock and Vertex skip their own login, and the region and
 * project it sends are the proxy's to replace.
 */
function apiEnv(
  api: Api,
  endpoint: string,
  credential: "api-key" | "oauth",
): Record<string, string> {
  if (api === "bedrock") {
    return {
      CLAUDE_CODE_USE_BEDROCK: "1",
      ANTHROPIC_BEDROCK_BASE_URL: endpoint,
      CLAUDE_CODE_SKIP_BEDROCK_AUTH: "1",
      AWS_REGION: "us-east-1",
    };
  }
  if (api === "vertex") {
    return {
      CLAUDE_CODE_USE_VERTEX: "1",
      ANTHROPIC_VERTEX_BASE_URL: endpoint,
      CLAUDE_CODE_SKIP_VERTEX_AUTH: "1",
      ANTHROPIC_VERTEX_PROJECT_ID: "nightmill",
      CLOUD_ML_REGION: "global",
    };
  }
  return {
    ANTHROPIC_BASE_URL: endpoint,
    ...(credential === "api-key"
      ? { ANTHROPIC_API_KEY: SECRET_PLACEHOLDER }
      : { CLAUDE_CODE_OAUTH_TOKEN: SECRET_PLACEHOLDER }),
  };
}

function gitConfig(author: { name: string; email: string }): string {
  const value = (text: string) => `"${text.replace(/["\\\n]/g, "")}"`;
  return [
    "[user]",
    `\tname = ${value(author.name)}`,
    `\temail = ${value(author.email)}`,
    "[commit]",
    "\tgpgsign = false",
    "",
  ].join("\n");
}

/**
 * Claude Code, headless: `claude -p` with the prompt on standard input and
 * `stream-json` output. It runs in the sandbox with all permissions, because
 * the sandbox is the boundary: no credentials, no network but the proxy.
 */
export class ClaudeCodeRuntime implements AgentRuntime {
  readonly #settings: ClaudeCodeSettings;

  constructor(settings: ClaudeCodeSettingsInput) {
    this.#settings = ClaudeCodeSettings.parse(settings);
  }

  get image(): string {
    return this.#settings.image;
  }

  /** Models of Anthropic's API, Bedrock or Vertex, or a provider named as one under `apis`. */
  supports(model: string): boolean {
    try {
      modelOf(model, this.#settings.apis);
      return true;
    } catch {
      return false;
    }
  }

  invocation(task: AgentTask): AgentInvocation {
    const { home, credential, gitAuthor, maxBudgetUsd, image, apis, smallModel } = this.#settings;
    const model = modelOf(task.model, apis);
    const dir = posix.join(home, ".nightmill");
    const promptFile = posix.join(dir, "prompt.md");
    const args = [
      "-p",
      "--output-format",
      "stream-json",
      "--verbose",
      "--model",
      model.name,
      "--permission-mode",
      "bypassPermissions",
      "--no-session-persistence",
    ];
    if (maxBudgetUsd !== undefined) args.push("--max-budget-usd", String(maxBudgetUsd));

    // Outside the workspace: they are not the repository's, and are not committed.
    const principles = task.organizationPrinciples.map(({ name, text }) => ({
      path: posix.join(dir, "principles", `${name}.md`),
      content: `${text.trim()}\n`,
    }));
    // Claude Code finds personal skills here, and uses one when its description fits.
    const skills = task.organizationSkills.map(({ name, description, text }) => ({
      path: posix.join(home, ".claude", "skills", name, "SKILL.md"),
      content: skillFile(name, description, text),
    }));
    const files = [
      ...principles,
      ...skills,
      {
        path: promptFile,
        content: buildPrompt(
          task,
          principles.map(({ path }) => path),
        ),
      },
      { path: posix.join(home, ".gitconfig"), content: gitConfig(gitAuthor) },
    ];
    if (task.mcpServers.length > 0) {
      const mcpFile = posix.join(dir, "mcp.json");
      const servers = Object.fromEntries(
        task.mcpServers.map((server) => [server.name, { type: "http", url: server.url }]),
      );
      files.push({
        path: mcpFile,
        content: `${JSON.stringify({ mcpServers: servers }, null, 2)}\n`,
      });
      args.push("--mcp-config", mcpFile, "--strict-mcp-config");
    }

    return {
      image,
      // The prompt goes in on standard input: no limit on its length, and it
      // stays a file, which the run checks scan like everything else.
      command: ["/bin/sh", "-c", 'exec claude "$@" < "$0"', promptFile, ...args],
      env: {
        ...apiEnv(model.api, task.modelEndpoint, credential),
        ...(smallModel ? { ANTHROPIC_DEFAULT_HAIKU_MODEL: smallModel } : {}),
        CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
        DISABLE_AUTOUPDATER: "1",
      },
      files,
      egress: [],
    };
  }

  parseLine(line: string): AgentEvent[] {
    return parseStreamLine(line);
  }
}
