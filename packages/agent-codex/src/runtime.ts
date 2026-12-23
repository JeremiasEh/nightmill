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
import { EventReader } from "./events.js";

const PINNED_IMAGE = /^(?:[^\s@]+@)?sha256:[0-9a-f]{64}$/;
const PROVIDER = /^[a-z][a-z0-9-]*$/;

export const CodexSettings = z.strictObject({
  /** Image with Codex, built from `images/agent-codex`, pinned by digest. */
  image: z.string().regex(PINNED_IMAGE, "pin the image by digest"),
  /**
   * Providers of the egress proxy that serve the Responses API, which is all
   * Codex speaks. By default every one but `anthropic`, whose API has none.
   */
  providers: z.array(z.string().regex(PROVIDER)).min(1).optional(),
  /**
   * What a model of a provider other than OpenAI can hold, which Codex cannot
   * know: it compacts the conversation before the context is full.
   */
  contextWindow: z.number().int().positive().default(128_000),
  /** The run user's home, as set by the runner. */
  home: z.string().startsWith("/").default("/home/nightmill"),
  /** Author of the agent's commits. */
  gitAuthor: z
    .strictObject({ name: z.string().min(1), email: z.string().min(3) })
    .default({ name: "nightmill", email: "nightmill@users.noreply.localhost" }),
});
export type CodexSettings = z.infer<typeof CodexSettings>;
export type CodexSettingsInput = z.input<typeof CodexSettings>;

/** `openai/gpt-5.5` → `openai` and `gpt-5.5`; a model may have slashes of its own. */
function splitModel(model: string): { provider: string; name: string } {
  const [provider, ...rest] = model.split("/");
  const name = rest.join("/");
  if (!provider || !name)
    throw new Error(`Codex needs a \`<provider>/<model>\` model, not \`${model}\``);
  return { provider, name };
}

/** A TOML basic string: JSON's escapes are TOML's. */
const toml = (value: string) => JSON.stringify(value);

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

/** The variable Codex reads the key from; the egress proxy replaces it with the real one. */
const KEY_VARIABLE = "NIGHTMILL_MODEL_KEY";

/**
 * Codex CLI, headless: `codex exec --json` with the prompt on standard input.
 * It reaches the model through the egress proxy, which adds the credential.
 * It runs without Codex's own sandbox and approvals: the sandbox nightmill
 * starts it in is the boundary. It reads no configuration of the repository,
 * which it does not trust, and keeps no sessions.
 */
export class CodexRuntime implements AgentRuntime {
  readonly #settings: CodexSettings;
  readonly #events = new EventReader();

  constructor(settings: CodexSettingsInput) {
    this.#settings = CodexSettings.parse(settings);
  }

  get image(): string {
    return this.#settings.image;
  }

  /** A model of a provider that serves the Responses API. */
  supports(model: string): boolean {
    const [provider, ...rest] = model.split("/");
    if (!provider || rest.join("/") === "") return false;
    const { providers } = this.#settings;
    return providers === undefined ? provider !== "anthropic" : providers.includes(provider);
  }

  invocation(task: AgentTask): AgentInvocation {
    const { home, gitAuthor, image, contextWindow } = this.#settings;
    const { provider, name } = splitModel(task.model);
    const dir = posix.join(home, ".nightmill");
    const codexHome = posix.join(home, ".codex");
    const promptFile = posix.join(dir, "prompt.md");

    const principles = task.organizationPrinciples.map(({ name: principle, text }) => ({
      path: posix.join(dir, "principles", `${principle}.md`),
      content: `${text.trim()}\n`,
    }));
    // Codex finds skills here, and uses one when its description fits.
    const skills = task.organizationSkills.map(({ name: skill, description, text }) => ({
      path: posix.join(codexHome, "skills", skill, "SKILL.md"),
      content: skillFile(skill, description, text),
    }));
    const config = [
      `model = ${toml(name)}`,
      `model_provider = "nightmill"`,
      `approval_policy = "never"`,
      `sandbox_mode = "danger-full-access"`,
      `web_search = "disabled"`,
      "check_for_update_on_startup = false",
      // Codex knows what OpenAI's models hold, not what others do.
      ...(provider === "openai" ? [] : [`model_context_window = ${contextWindow}`]),
      "",
      "[history]",
      `persistence = "none"`,
      "",
      "[model_providers.nightmill]",
      `name = ${toml(provider)}`,
      // An OpenAI-compatible upstream ends in `/v1`, and so does the proxy's address for it.
      `base_url = ${toml(task.modelEndpoint)}`,
      `env_key = ${toml(KEY_VARIABLE)}`,
      `wire_api = "responses"`,
      ...task.mcpServers.flatMap((server) => [
        "",
        `[mcp_servers.${toml(server.name)}]`,
        `url = ${toml(server.url)}`,
      ]),
      "",
    ].join("\n");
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
      { path: posix.join(codexHome, "config.toml"), content: config },
      { path: posix.join(home, ".gitconfig"), content: gitConfig(gitAuthor) },
    ];

    return {
      image,
      // The prompt goes in on standard input: no limit on its length.
      command: [
        "/bin/sh",
        "-c",
        'exec codex exec --json --color never --ephemeral --skip-git-repo-check --ignore-rules --web-search disabled --dangerously-bypass-approvals-and-sandbox --cd "$1" - < "$0"',
        promptFile,
        task.workspace,
      ],
      env: { CODEX_HOME: codexHome, [KEY_VARIABLE]: SECRET_PLACEHOLDER },
      files,
      egress: [],
    };
  }

  parseLine(line: string): AgentEvent[] {
    return this.#events.read(line);
  }
}
