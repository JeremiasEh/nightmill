import { posix } from "node:path";
import {
  type AgentEvent,
  type AgentInvocation,
  type AgentRuntime,
  type AgentTask,
  SECRET_PLACEHOLDER,
} from "@nightmill/sdk";
import { z } from "zod";
import { buildPrompt } from "./prompt.js";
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
});
export type ClaudeCodeSettings = z.infer<typeof ClaudeCodeSettings>;
export type ClaudeCodeSettingsInput = z.input<typeof ClaudeCodeSettings>;

/** `anthropic/claude-opus-5-5` → `claude-opus-5-5`. */
function anthropicModel(model: string): string {
  const [provider, name, ...rest] = model.split("/");
  if (provider !== "anthropic" || !name || rest.length > 0) {
    throw new Error(`Claude Code needs an \`anthropic/<model>\` model, not \`${model}\``);
  }
  return name;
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

  invocation(task: AgentTask): AgentInvocation {
    const { home, credential, gitAuthor, maxBudgetUsd, image } = this.#settings;
    const dir = posix.join(home, ".nightmill");
    const promptFile = posix.join(dir, "prompt.md");
    const args = [
      "-p",
      "--output-format",
      "stream-json",
      "--verbose",
      "--model",
      anthropicModel(task.model),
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
        ANTHROPIC_BASE_URL: task.modelEndpoint,
        ...(credential === "api-key"
          ? { ANTHROPIC_API_KEY: SECRET_PLACEHOLDER }
          : { CLAUDE_CODE_OAUTH_TOKEN: SECRET_PLACEHOLDER }),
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

/** A skill as Claude Code reads it: YAML front matter, then the instructions. */
export function skillFile(name: string, description: string, text: string): string {
  // JSON strings are YAML strings: no line of the description can end the front matter.
  const front = `name: ${name}\ndescription: ${JSON.stringify(description.replace(/\s+/g, " ").trim())}`;
  return `---\n${front}\n---\n\n${text.trim()}\n`;
}
