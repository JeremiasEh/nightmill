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

/** How OpenCode speaks to a provider: the AI SDK package it uses for it, all built in. */
const APIS = {
  anthropic: "@ai-sdk/anthropic",
  openai: "@ai-sdk/openai",
  "openai-compatible": "@ai-sdk/openai-compatible",
} as const;
type Api = keyof typeof APIS;

export const OpenCodeSettings = z.strictObject({
  /** Image with OpenCode, built from `images/agent-opencode`, pinned by digest. */
  image: z.string().regex(PINNED_IMAGE, "pin the image by digest"),
  /**
   * How OpenCode speaks to each provider of the egress proxy, by its name.
   * By default `anthropic` and `openai` as themselves, any other as an
   * OpenAI-compatible API.
   */
  apis: z
    .record(
      z.string().regex(/^[a-z][a-z0-9-]*$/),
      z.enum(["anthropic", "openai", "openai-compatible"]),
    )
    .default({}),
  /**
   * What a model of an OpenAI-compatible provider can hold, which OpenCode
   * cannot know: it compacts the conversation before the context is full.
   */
  limits: z
    .strictObject({
      context: z.number().int().positive(),
      output: z.number().int().positive(),
    })
    .default({ context: 128_000, output: 16_000 }),
  /** The run user's home, as set by the runner. */
  home: z.string().startsWith("/").default("/home/nightmill"),
  /** Author of the agent's commits. */
  gitAuthor: z
    .strictObject({ name: z.string().min(1), email: z.string().min(3) })
    .default({ name: "nightmill", email: "nightmill@users.noreply.localhost" }),
});
export type OpenCodeSettings = z.infer<typeof OpenCodeSettings>;
export type OpenCodeSettingsInput = z.input<typeof OpenCodeSettings>;

/** `ollama/qwen3:8b` → `ollama` and `qwen3:8b`; a model may have slashes of its own. */
function splitModel(model: string): { provider: string; name: string } {
  const [provider, ...rest] = model.split("/");
  const name = rest.join("/");
  if (!provider || !name)
    throw new Error(`OpenCode needs a \`<provider>/<model>\` model, not \`${model}\``);
  return { provider, name };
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
 * Switches that keep OpenCode to what nightmill gives it: no downloads (the
 * sandbox has no network but the proxy), no plugins, and no config from the
 * repository, which an agent may have written.
 */
const QUIET = {
  OPENCODE_PURE: "1",
  OPENCODE_DISABLE_PROJECT_CONFIG: "1",
  OPENCODE_DISABLE_DEFAULT_PLUGINS: "1",
  OPENCODE_DISABLE_MODELS_FETCH: "1",
  OPENCODE_DISABLE_AUTOUPDATE: "1",
  OPENCODE_DISABLE_LSP_DOWNLOAD: "1",
};

/**
 * OpenCode, headless: `opencode run --format json` with the prompt on
 * standard input. It reaches every model through the egress proxy, which adds
 * the credential, and may do anything in the sandbox, which is the boundary.
 */
export class OpenCodeRuntime implements AgentRuntime {
  readonly #settings: OpenCodeSettings;
  readonly #events = new EventReader();

  constructor(settings: OpenCodeSettingsInput) {
    this.#settings = OpenCodeSettings.parse(settings);
  }

  get image(): string {
    return this.#settings.image;
  }

  /** Any model with a provider. */
  supports(model: string): boolean {
    const [provider, ...rest] = model.split("/");
    return Boolean(provider) && rest.join("/") !== "";
  }

  invocation(task: AgentTask): AgentInvocation {
    const { home, gitAuthor, image, apis, limits } = this.#settings;
    const { provider, name } = splitModel(task.model);
    const api: Api =
      apis[provider] ??
      (provider === "anthropic" || provider === "openai" ? provider : "openai-compatible");
    const dir = posix.join(home, ".nightmill");
    const promptFile = posix.join(dir, "prompt.md");
    const configFile = posix.join(dir, "opencode.json");

    const principles = task.organizationPrinciples.map(({ name: principle, text }) => ({
      path: posix.join(dir, "principles", `${principle}.md`),
      content: `${text.trim()}\n`,
    }));
    // OpenCode finds skills here, and uses one when its description fits.
    const skills = task.organizationSkills.map(({ name: skill, description, text }) => ({
      path: posix.join(home, ".config", "opencode", "skills", skill, "SKILL.md"),
      content: skillFile(skill, description, text),
    }));
    const config = {
      $schema: "https://opencode.ai/config.json",
      autoupdate: false,
      share: "disabled",
      model: `${provider}/${name}`,
      // Titles and other side work: no second model, which the run may not reach.
      small_model: `${provider}/${name}`,
      // Only the proxy's provider; OpenCode's own hosted models are out of reach anyway.
      enabled_providers: [provider],
      ...(provider === "opencode" ? {} : { disabled_providers: ["opencode"] }),
      provider: {
        [provider]: {
          npm: APIS[api],
          name: provider,
          options: {
            // Anthropic's SDK puts `/v1` itself; an OpenAI-compatible upstream ends in it.
            baseURL: api === "anthropic" ? `${task.modelEndpoint}/v1` : task.modelEndpoint,
            // The proxy replaces it with the real credential.
            apiKey: SECRET_PLACEHOLDER,
          },
          models: {
            [name]: {
              name,
              tool_call: true,
              ...(api === "openai-compatible" ? { limit: limits } : {}),
            },
          },
        },
      },
      mcp: Object.fromEntries(
        task.mcpServers.map((server) => [
          server.name,
          { type: "remote", url: server.url, enabled: true },
        ]),
      ),
    };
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
      { path: configFile, content: `${JSON.stringify(config, null, 2)}\n` },
      { path: posix.join(home, ".gitconfig"), content: gitConfig(gitAuthor) },
    ];

    return {
      image,
      // The prompt goes in on standard input: no limit on its length.
      command: [
        "/bin/sh",
        "-c",
        'exec opencode run --pure --format json --auto --model "$1" < "$0"',
        promptFile,
        `${provider}/${name}`,
      ],
      env: { ...QUIET, OPENCODE_CONFIG: configFile },
      files,
      egress: [],
    };
  }

  parseLine(line: string): AgentEvent[] {
    return this.#events.read(line);
  }
}
